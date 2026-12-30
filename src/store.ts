import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type {
  InvoiceRecord,
  InvoiceStatus,
  SerializedSidecarState,
  WebhookDeliveryRecord,
  WebhookEventType,
} from "./types";
import { HEX_64_RE, isValidNanoAddress, rawToXno, UINT_RE } from "./types";

const MAX_DELIVERED = 200;
const MAX_FAILED = 1000;
const SAVE_SOON_MS = 250;
const MAX_ACCOUNT_INDEX = 2_147_483_647;
const INVOICE_ID_RE = /^inv_[0-9a-f]{20}$/;
const VALID_STATUSES = new Set<InvoiceStatus>([
  "pending",
  "partial",
  "paid",
  "swept",
  "expired",
]);
const VALID_DELIVERY_STATUSES = new Set(["pending", "delivered", "failed"]);
const VALID_EVENTS = new Set<WebhookEventType>([
  "invoice.created",
  "invoice.partial",
  "invoice.paid",
  "invoice.swept",
  "invoice.expired",
  "invoice.late_payment",
  "invoice.extra_payment",
]);

function isHex64Array(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === "string" && HEX_64_RE.test(item));
}

function isRecordOf(v: unknown, check: (key: string, value: unknown) => boolean): boolean {
  return (
    !!v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.entries(v).every(([key, value]) => check(key, value))
  );
}

function isHex64(v: unknown): boolean {
  return typeof v === "string" && HEX_64_RE.test(v);
}

function isPendingBlock(v: unknown): boolean {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  const b = p.block as Record<string, unknown> | undefined;
  return (
    (p.kind === "sweep" || (p.kind === "receive" && isHex64(p.source))) &&
    isHex64(p.hash) &&
    !!b &&
    typeof b === "object" &&
    b.type === "state" &&
    ["account", "previous", "representative", "balance", "link", "signature", "work"].every(
      (k) => typeof b[k] === "string"
    )
  );
}

/** Makes a rename durable. Windows cannot fsync a directory, so failures are ignored. */
function fsyncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Not supported on this filesystem
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export class InvoiceStore {
  private readonly stateFile?: string;
  private readonly seedFingerprint: string;
  private readonly beforeWrite?: () => void;
  private nextAccountIndex = 0;
  private readonly invoices = new Map<string, InvoiceRecord>();
  private readonly byAddress = new Map<string, string>();
  private deliveries: WebhookDeliveryRecord[] = [];
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  /** `beforeWrite` runs before every write and may throw to prevent it. */
  constructor(options: { stateFile?: string; seedFingerprint: string; beforeWrite?: () => void }) {
    this.beforeWrite = options.beforeWrite;
    this.stateFile = options.stateFile;
    this.seedFingerprint = options.seedFingerprint;
    this.load();
  }

  private load(): void {
    if (!this.stateFile || !existsSync(this.stateFile)) return;
    const raw = readFileSync(this.stateFile, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid merchant sidecar state file");
    }
    const data = parsed as Partial<SerializedSidecarState>;
    if (data.version !== 1) {
      throw new Error("Unsupported merchant sidecar state version");
    }
    if (data.seedFingerprint !== this.seedFingerprint) {
      throw new Error(
        "State file seedFingerprint does not match configured NANO_MERCHANT_SEED"
      );
    }
    if (
      typeof data.nextAccountIndex !== "number" ||
      !Number.isInteger(data.nextAccountIndex) ||
      data.nextAccountIndex < 0 ||
      data.nextAccountIndex > MAX_ACCOUNT_INDEX + 1
    ) {
      throw new Error("Invalid nextAccountIndex in state file");
    }
    if (!Array.isArray(data.invoices) || !Array.isArray(data.deliveries)) {
      throw new Error("Corrupted invoices/deliveries arrays in state file");
    }

    const seenIndices = new Set<number>();
    let maxIndex = -1;

    for (const inv of data.invoices) {
      if (
        !inv ||
        typeof inv !== "object" ||
        Array.isArray(inv) ||
        typeof inv.id !== "string" ||
        !INVOICE_ID_RE.test(inv.id) ||
        typeof inv.depositAddress !== "string" ||
        !isValidNanoAddress(inv.depositAddress) ||
        typeof inv.accountIndex !== "number" ||
        !Number.isInteger(inv.accountIndex) ||
        inv.accountIndex < 0 ||
        inv.accountIndex > MAX_ACCOUNT_INDEX ||
        typeof inv.status !== "string" ||
        !VALID_STATUSES.has(inv.status as InvoiceStatus) ||
        typeof inv.latePayment !== "boolean" ||
        typeof inv.amountRaw !== "string" ||
        !UINT_RE.test(inv.amountRaw) ||
        typeof inv.receivedRaw !== "string" ||
        !UINT_RE.test(inv.receivedRaw) ||
        typeof inv.overpaidRaw !== "string" ||
        !UINT_RE.test(inv.overpaidRaw) ||
        typeof inv.amountXno !== "string" ||
        typeof inv.receivedXno !== "string" ||
        typeof inv.createdAt !== "number" ||
        !Number.isFinite(inv.createdAt) ||
        typeof inv.expiresAt !== "number" ||
        !Number.isFinite(inv.expiresAt) ||
        !isHex64Array(inv.txHashes) ||
        !isHex64Array(inv.receiveHashes)
      ) {
        throw new Error("Invalid invoice record in state file");
      }
      if (inv.sweepHashes !== undefined && !isHex64Array(inv.sweepHashes)) {
        throw new Error("Invalid sweepHashes in state file");
      }
      if (inv.sweepHash !== undefined && (typeof inv.sweepHash !== "string" || !HEX_64_RE.test(inv.sweepHash))) {
        throw new Error("Invalid sweepHash in state file");
      }
      if (
        inv.legacyReceivedBaseRaw !== undefined &&
        (typeof inv.legacyReceivedBaseRaw !== "string" || !UINT_RE.test(inv.legacyReceivedBaseRaw))
      ) {
        throw new Error("Invalid legacyReceivedBaseRaw in state file");
      }
      if (inv.paidAt !== undefined && (typeof inv.paidAt !== "number" || !Number.isFinite(inv.paidAt))) {
        throw new Error("Invalid paidAt in state file");
      }
      if (inv.sweptAt !== undefined && (typeof inv.sweptAt !== "number" || !Number.isFinite(inv.sweptAt))) {
        throw new Error("Invalid sweptAt in state file");
      }
      if (inv.orderId !== undefined && typeof inv.orderId !== "string") {
        throw new Error("Invalid orderId in state file");
      }
      if (inv.metadata !== undefined) {
        if (!inv.metadata || typeof inv.metadata !== "object" || Array.isArray(inv.metadata)) {
          throw new Error("Invalid metadata in state file");
        }
        for (const [k, v] of Object.entries(inv.metadata)) {
          if (k === "__proto__" || k === "constructor" || k === "prototype" || typeof v !== "string") {
            throw new Error("Invalid metadata entry in state file");
          }
        }
      }
      if (inv.receivedByTx !== undefined) {
        if (
          !inv.receivedByTx ||
          typeof inv.receivedByTx !== "object" ||
          Array.isArray(inv.receivedByTx)
        ) {
          throw new Error("Invalid receivedByTx in state file");
        }
        for (const [k, v] of Object.entries(inv.receivedByTx)) {
          if (!HEX_64_RE.test(k) || typeof v !== "string" || !UINT_RE.test(v)) {
            throw new Error("Invalid receivedByTx entry in state file");
          }
        }
      }
      if (
        (inv.receivedAtByTx !== undefined &&
          !isRecordOf(inv.receivedAtByTx, (k, v) => HEX_64_RE.test(k) && Number.isFinite(v))) ||
        (inv.pocketedByTx !== undefined &&
          !isRecordOf(inv.pocketedByTx, (k, v) => HEX_64_RE.test(k) && isHex64(v))) ||
        (inv.pendingBlock !== undefined && !isPendingBlock(inv.pendingBlock)) ||
        (inv.needsSettlement !== undefined && typeof inv.needsSettlement !== "boolean") ||
        (inv.eventSequence !== undefined && !Number.isSafeInteger(inv.eventSequence))
      ) {
        throw new Error("Invalid settlement data in state file");
      }
      if (this.invoices.has(inv.id)) {
        throw new Error(`Duplicate invoice id in state file: ${inv.id}`);
      }
      if (this.byAddress.has(inv.depositAddress)) {
        throw new Error(`Duplicate depositAddress in state file: ${inv.depositAddress}`);
      }
      if (seenIndices.has(inv.accountIndex)) {
        throw new Error(`Duplicate accountIndex in state file: ${inv.accountIndex}`);
      }
      seenIndices.add(inv.accountIndex);
      if (inv.accountIndex > maxIndex) maxIndex = inv.accountIndex;

      this.invoices.set(inv.id, inv);
      this.byAddress.set(inv.depositAddress, inv.id);
    }

    if (data.nextAccountIndex <= maxIndex) {
      throw new Error(
        `State file nextAccountIndex (${data.nextAccountIndex}) must exceed max invoice accountIndex (${maxIndex})`
      );
    }

    const validDeliveries: WebhookDeliveryRecord[] = [];
    for (const d of data.deliveries) {
      if (
        !d ||
        typeof d !== "object" ||
        Array.isArray(d) ||
        typeof d.id !== "string" ||
        typeof d.invoiceId !== "string" ||
        typeof d.event !== "string" ||
        !VALID_EVENTS.has(d.event as WebhookEventType) ||
        typeof d.url !== "string" ||
        typeof d.attempts !== "number" ||
        !Number.isInteger(d.attempts) ||
        d.attempts < 0 ||
        typeof d.status !== "string" ||
        !VALID_DELIVERY_STATUSES.has(d.status) ||
        typeof d.createdAt !== "number" ||
        !Number.isFinite(d.createdAt) ||
        (d.body !== undefined && typeof d.body !== "string") ||
        (d.nextAttemptAt !== undefined && !Number.isFinite(d.nextAttemptAt))
      ) {
        throw new Error("Invalid webhook delivery record in state file");
      }
      validDeliveries.push(d);
    }

    this.nextAccountIndex = data.nextAccountIndex;
    this.deliveries = validDeliveries;
  }

  /** Drops the oldest finished deliveries. Pending ones are the outbox and are never dropped. */
  private trimDeliveries(): void {
    let delivered = 0;
    let failed = 0;
    const kept: WebhookDeliveryRecord[] = [];
    for (let i = this.deliveries.length - 1; i >= 0; i--) {
      const d = this.deliveries[i];
      if (d.status === "delivered" && ++delivered > MAX_DELIVERED) continue;
      if (d.status === "failed" && ++failed > MAX_FAILED) continue;
      kept.push(d);
    }
    this.deliveries = kept.reverse();
  }

  /**
   * Applies `mutate` to an invoice (and to the webhook outbox) and saves everything in one
   * atomic write. If the write fails, memory is put back as it was and the error is thrown.
   */
  public commit(invoice: InvoiceRecord, mutate: () => void): void {
    const before = structuredClone(invoice);
    const prevDeliveries = this.deliveries.slice();
    try {
      mutate();
      this.save();
    } catch (err) {
      for (const key of Object.keys(invoice)) {
        delete (invoice as unknown as Record<string, unknown>)[key];
      }
      Object.assign(invoice, before);
      this.deliveries = prevDeliveries;
      throw err;
    }
  }

  /** Saves shortly. Only for bookkeeping whose loss would at worst repeat a webhook attempt. */
  public saveSoon(): void {
    if (!this.stateFile || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        this.save();
      } catch (err) {
        console.error(
          `[nano-merchant-sidecar] Could not save state: ${err instanceof Error ? err.message : err}`
        );
        this.saveSoon();
      }
    }, SAVE_SOON_MS);
    this.saveTimer.unref?.();
  }

  public flush(): void {
    if (this.saveTimer) this.save();
  }

  public save(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.trimDeliveries();
    if (!this.stateFile) return;
    this.beforeWrite?.();
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const payload: SerializedSidecarState = {
      version: 1,
      nextAccountIndex: this.nextAccountIndex,
      seedFingerprint: this.seedFingerprint,
      invoices: Array.from(this.invoices.values()),
      deliveries: this.deliveries,
    };
    const tmp = `${this.stateFile}.tmp-${randomBytes(8).toString("hex")}`;
    let fd: number | undefined;
    try {
      fd = openSync(tmp, "wx", 0o600);
      writeFileSync(fd, JSON.stringify(payload), { encoding: "utf8" });
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tmp, this.stateFile);
      fsyncDirectory(dirname(this.stateFile));
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close failure
        }
      }
      try {
        unlinkSync(tmp);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
  }

  public allocateIndexAndCreateInvoice(input: {
    deriveAddress: (index: number) => string;
    amountRaw: bigint;
    ttlSeconds: number;
    nowSeconds: number;
    orderId?: string;
    metadata?: Record<string, string>;
    /** Skip every index below this one (they were found to be in use already). */
    minAccountIndex?: number;
    /** Runs before the save, so whatever it queues is stored together with the invoice. */
    onCreate?: (invoice: InvoiceRecord) => void;
  }): InvoiceRecord {
    const accountIndex = Math.max(this.nextAccountIndex, input.minAccountIndex ?? 0);
    const depositAddress = input.deriveAddress(accountIndex);
    const id = `inv_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const record: InvoiceRecord = {
      id,
      ...(input.orderId ? { orderId: input.orderId } : {}),
      status: "pending",
      latePayment: false,
      accountIndex,
      depositAddress,
      amountRaw: input.amountRaw.toString(),
      amountXno: rawToXno(input.amountRaw),
      receivedRaw: "0",
      receivedXno: "0",
      overpaidRaw: "0",
      createdAt: input.nowSeconds,
      expiresAt: input.nowSeconds + input.ttlSeconds,
      txHashes: [],
      receiveHashes: [],
      receivedByTx: {},
      sweepHashes: [],
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };

    const prevNext = this.nextAccountIndex;
    const prevDeliveries = this.deliveries.slice();
    this.nextAccountIndex = accountIndex + 1;
    this.invoices.set(id, record);
    this.byAddress.set(depositAddress, id);
    try {
      input.onCreate?.(record);
      // Persist atomically BEFORE returning so HD index is never reused after restart.
      this.save();
    } catch (err) {
      this.nextAccountIndex = prevNext;
      this.deliveries = prevDeliveries;
      this.invoices.delete(id);
      this.byAddress.delete(depositAddress);
      throw err;
    }
    return record;
  }

  public peekNextAccountIndex(): number {
    return this.nextAccountIndex;
  }

  /**
   * Appends invoices to `<stateFile>.archive.jsonl`, then removes them from the live state.
   * Their HD indexes stay used forever because nextAccountIndex never goes back.
   */
  public archive(ids: string[]): void {
    const records = ids.map((id) => this.invoices.get(id)).filter((i) => i !== undefined);
    if (!this.stateFile || records.length === 0) return;
    this.beforeWrite?.();
    appendFileSync(
      `${this.stateFile}.archive.jsonl`,
      records.map((r) => `${JSON.stringify(r)}\n`).join(""),
      { encoding: "utf8", mode: 0o600, flush: true }
    );
    for (const r of records) {
      this.invoices.delete(r.id);
      this.byAddress.delete(r.depositAddress);
    }
    try {
      this.save();
    } catch (err) {
      for (const r of records) {
        this.invoices.set(r.id, r);
        this.byAddress.set(r.depositAddress, r.id);
      }
      throw err;
    }
  }

  public all(): InvoiceRecord[] {
    return Array.from(this.invoices.values());
  }

  public get(id: string): InvoiceRecord | undefined {
    return this.invoices.get(id);
  }

  public getByAddress(address: string): InvoiceRecord | undefined {
    const id = this.byAddress.get(address);
    return id ? this.invoices.get(id) : undefined;
  }

  public list(filter?: { status?: InvoiceStatus; limit?: number }): InvoiceRecord[] {
    let items = Array.from(this.invoices.values());
    if (filter?.status) {
      items = items.filter((i) => i.status === filter.status);
    }
    items.sort((a, b) => b.createdAt - a.createdAt || b.accountIndex - a.accountIndex);
    if (filter?.limit !== undefined) {
      const clamped = Math.max(1, Math.min(500, Math.floor(filter.limit)));
      items = items.slice(0, clamped);
    }
    return items;
  }

  public getActiveInvoices(): InvoiceRecord[] {
    return Array.from(this.invoices.values()).filter(
      (i) => i.status === "pending" || i.status === "partial" || i.status === "paid"
    );
  }

  /** Adds a delivery to the outbox without saving; use inside `commit` or `onCreate`. */
  public queueDelivery(delivery: WebhookDeliveryRecord): void {
    this.deliveries.push(delivery);
  }

  public getDelivery(id: string): WebhookDeliveryRecord | undefined {
    return this.deliveries.find((d) => d.id === id);
  }

  public pendingDeliveries(): WebhookDeliveryRecord[] {
    return this.deliveries.filter((d) => d.status === "pending");
  }

  public recordDelivery(delivery: WebhookDeliveryRecord): void {
    const snapshot: WebhookDeliveryRecord = { ...delivery };
    const prev = this.deliveries.slice();
    const idx = this.deliveries.findIndex((d) => d.id === snapshot.id);
    if (idx >= 0) this.deliveries[idx] = snapshot;
    else this.deliveries.push(snapshot);
    try {
      this.save();
    } catch (err) {
      this.deliveries = prev;
      throw err;
    }
  }

  /** Newest first, without the stored bodies. */
  public listDeliveries(limit = 50): WebhookDeliveryRecord[] {
    return this.deliveries
      .slice(-Math.min(MAX_DELIVERED + MAX_FAILED, Math.max(1, limit)))
      .reverse()
      .map(({ body: _body, ...rest }) => rest);
  }
}
