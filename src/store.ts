import { randomBytes, randomUUID } from "node:crypto";
import {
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

const MAX_DELIVERIES = 200;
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
]);

function isHex64Array(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === "string" && HEX_64_RE.test(item));
}

export class InvoiceStore {
  private readonly stateFile?: string;
  private readonly seedFingerprint: string;
  private nextAccountIndex = 0;
  private readonly invoices = new Map<string, InvoiceRecord>();
  private readonly byAddress = new Map<string, string>();
  private deliveries: WebhookDeliveryRecord[] = [];

  constructor(options: { stateFile?: string; seedFingerprint: string }) {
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
    for (const d of data.deliveries.slice(-MAX_DELIVERIES)) {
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
        !Number.isFinite(d.createdAt)
      ) {
        throw new Error("Invalid webhook delivery record in state file");
      }
      validDeliveries.push(d);
    }

    this.nextAccountIndex = data.nextAccountIndex;
    this.deliveries = validDeliveries;
  }

  public save(): void {
    if (!this.stateFile) return;
    mkdirSync(dirname(this.stateFile), { recursive: true });
    const payload: SerializedSidecarState = {
      version: 1,
      nextAccountIndex: this.nextAccountIndex,
      seedFingerprint: this.seedFingerprint,
      invoices: Array.from(this.invoices.values()),
      deliveries: this.deliveries.slice(-MAX_DELIVERIES),
    };
    const tmp = `${this.stateFile}.tmp-${randomBytes(8).toString("hex")}`;
    let fd: number | undefined;
    try {
      fd = openSync(tmp, "wx", 0o600);
      writeFileSync(fd, JSON.stringify(payload, null, 2), { encoding: "utf8" });
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tmp, this.stateFile);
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
  }): InvoiceRecord {
    const accountIndex = this.nextAccountIndex;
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
    this.nextAccountIndex = accountIndex + 1;
    this.invoices.set(id, record);
    this.byAddress.set(depositAddress, id);
    try {
      // Persist atomically BEFORE returning so HD index is never reused after restart.
      this.save();
    } catch (err) {
      this.nextAccountIndex = prevNext;
      this.invoices.delete(id);
      this.byAddress.delete(depositAddress);
      throw err;
    }
    return record;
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

  public recordDelivery(delivery: WebhookDeliveryRecord): void {
    const snapshot: WebhookDeliveryRecord = { ...delivery };
    const prev = this.deliveries.slice();
    const idx = this.deliveries.findIndex((d) => d.id === snapshot.id);
    if (idx >= 0) {
      this.deliveries[idx] = snapshot;
    } else {
      this.deliveries.push(snapshot);
      if (this.deliveries.length > MAX_DELIVERIES) {
        this.deliveries = this.deliveries.slice(-MAX_DELIVERIES);
      }
    }
    try {
      this.save();
    } catch (err) {
      this.deliveries = prev;
      throw err;
    }
  }

  public listDeliveries(limit = 50): WebhookDeliveryRecord[] {
    return this.deliveries.slice(-Math.min(MAX_DELIVERIES, Math.max(1, limit))).reverse();
  }
}
