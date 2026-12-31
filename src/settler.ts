import WebSocket from "ws";
import { computeStateBlockHash } from "./blake2b";
import {
  DEV_POW_THRESHOLD,
  generateLocalDevWork,
  isValidWork,
  WORK_THRESHOLD_RECEIVE,
  WORK_THRESHOLD_SEND,
  type HdMerchantWallet,
  type SignedStateBlock,
} from "./hd-wallet";
import {
  addressKey,
  ZERO_HASH,
  type VerifiedStateBlock,
} from "./state-block";
import type { InvoiceStore } from "./store";
import {
  isValidNanoAddress,
  normalizeNanoAddress,
  rawToXno,
  UINT_RE,
  type InvoiceRecord,
  type PendingBlockRecord,
} from "./types";
import { distinctUrls, VerifiedRpc, type RpcReply } from "./verified-rpc";
import type { WebhookDispatcher } from "./webhooks";

const RECONCILE_CONCURRENCY = 4;
const MAX_CLOSED_PER_PASS = 20;
const DAY = 86_400;
/** How long an unconfirmed payment may hold back the expiry of an invoice. */
const EXPIRY_HOLD_SECONDS = 3600;
/** Consecutive unused indexes needed before allocation resumes after a used one was found. */
const RECOVERY_GAP = 20;
const MAX_RECOVERY_SCAN = 5000;

/** Seconds between checks of a closed invoice, by time since it expired. */
function closedCheckInterval(ageSeconds: number): number {
  if (ageSeconds < DAY) return 60;
  if (ageSeconds < 7 * DAY) return 600;
  if (ageSeconds < 30 * DAY) return 3600;
  return DAY;
}

interface AccountState {
  opened: boolean;
  frontier: string;
  balanceRaw: bigint;
  representative: string;
  /** Verified frontier block; absent for unopened accounts and after our own new blocks. */
  block?: VerifiedStateBlock;
}

interface Payment {
  hash: string;
  amountRaw: bigint;
  /** Enough nodes list it as not yet pocketed. */
  receivable: boolean;
}

/** No RPC node could say whether a deposit address is unused. */
export class AddressCheckError extends Error {}

export interface InvoiceSettlerOptions {
  wallet: HdMerchantWallet;
  store: InvoiceStore;
  webhooks: WebhookDispatcher;
  rpcUrl: string;
  workUrl?: string;
  wsUrl?: string;
  sweepTo?: string;
  pollIntervalMs?: number;
  devPow?: boolean;
  fetchImpl?: typeof fetch;
  nowSeconds?: () => number;
  rpcTimeoutMs?: number;
  /** Distinct RPC nodes that must confirm a payment (default: 2, or 1 with one RPC URL). */
  rpcQuorum?: number;
  /** Archive closed invoices older than this many days (default: off). */
  archiveAfterDays?: number;
  /** Pause between looks for the confirmation of a block just sent (default: 500 ms). */
  confirmPollMs?: number;
  /** Epoch link -> public key of its signer. Only needed for networks other than the live one. */
  epochSigners?: Readonly<Record<string, string>>;
}

export class InvoiceSettler {
  private readonly wallet: HdMerchantWallet;
  private readonly store: InvoiceStore;
  private readonly webhooks: WebhookDispatcher;
  private readonly rpc: VerifiedRpc;
  private readonly workUrls: string[];
  private readonly wsUrl?: string;
  private readonly sweepTo?: string;
  private readonly pollIntervalMs: number;
  private readonly devPow: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly nowSeconds: () => number;
  private readonly rpcTimeoutMs: number;

  private readonly invoiceLocks = new Map<string, Promise<unknown>>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly archiveAfterDays: number;
  /** Amounts by recipient and hash: a payment to one invoice is none to another. */
  private readonly verifiedPayments = new Map<string, bigint>();
  private readonly lastClosedCheck = new Map<string, number>();
  /** Closed invoices whose address a quorum showed to be settled since this process started. */
  private readonly provenSettled = new Set<string>();
  private readonly reportedPayments = new Set<string>();
  private readonly trackedAddresses = new Set<string>();
  private readonly queuedByWs = new Set<string>();
  private reconcilePass: Promise<void> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private ws: WebSocket | null = null;
  private wsSubscribed = false;
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsReconnectDelay = 1000;
  private closed = false;

  constructor(options: InvoiceSettlerOptions) {
    this.wallet = options.wallet;
    this.store = options.store;
    this.webhooks = options.webhooks;
    this.rpc = new VerifiedRpc({
      urls: options.rpcUrl,
      quorum: options.rpcQuorum,
      call: (url, body) => this.callRpc(url, body),
      confirmPollMs: options.confirmPollMs,
      epochSigners: options.epochSigners,
    });
    const archiveDays = options.archiveAfterDays ?? 0;
    if (!Number.isFinite(archiveDays) || archiveDays < 0) {
      throw new Error("archiveAfterDays must be >= 0");
    }
    this.archiveAfterDays = archiveDays;
    this.workUrls = distinctUrls(options.workUrl ?? options.rpcUrl);
    if (options.wsUrl) {
      const parsed = new URL(options.wsUrl);
      if (parsed.protocol !== "wss:" && parsed.protocol !== "ws:") {
        throw new Error("wsUrl must use wss:// or ws://");
      }
      this.wsUrl = options.wsUrl;
    }
    if (options.sweepTo) {
      if (!isValidNanoAddress(options.sweepTo)) {
        throw new Error(`Invalid sweepTo Nano address: ${options.sweepTo}`);
      }
      this.sweepTo = normalizeNanoAddress(options.sweepTo);
    }
    this.pollIntervalMs = options.pollIntervalMs ?? 5000;
    this.devPow = options.devPow === true;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 8000;
  }

  public start(): void {
    if (this.closed) return;
    if (this.pollIntervalMs > 0 && !this.pollTimer) {
      this.pollTimer = setInterval(() => {
        void this.reconcileActiveInvoices().catch((err) => this.logError("reconcile", err));
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    }
    if (this.wsUrl) {
      this.connectWs();
    }
  }

  private logError(what: string, err: unknown): void {
    if (this.closed) return;
    console.error(
      `[nano-merchant-sidecar] ${what} failed: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  /** Closed invoices need no fast polling; everything still waiting for money or a sweep does. */
  private isClosed(inv: InvoiceRecord): boolean {
    if (inv.needsSettlement || inv.pendingBlock) return false;
    if (inv.status === "pending" || inv.status === "partial") return false;
    return inv.status !== "paid" || !this.sweepTo;
  }

  private closedAge(inv: InvoiceRecord): number {
    return this.nowSeconds() - Math.max(inv.expiresAt, inv.paidAt ?? 0, inv.sweptAt ?? 0);
  }

  public trackInvoice(invoice: InvoiceRecord): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      if (!this.wsSubscribed) {
        this.ws.send(
          JSON.stringify({
            action: "subscribe",
            topic: "confirmation",
            options: { accounts: [invoice.depositAddress] },
          })
        );
        this.wsSubscribed = true;
        this.trackedAddresses.add(invoice.depositAddress);
      } else {
        this.trackedAddresses.add(invoice.depositAddress);
        this.ws.send(
          JSON.stringify({
            action: "update",
            topic: "confirmation",
            options: { accounts_add: [invoice.depositAddress] },
          })
        );
      }
    } catch {
      // Poll loop will still catch it
    }
  }

  private untrackAddress(address: string): void {
    if (!this.trackedAddresses.delete(address)) return;
    if (!this.ws || !this.wsSubscribed || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(
        JSON.stringify({
          action: "update",
          topic: "confirmation",
          options: { accounts_del: [address] },
        })
      );
    } catch {
      // Ignore
    }
  }

  private connectWs(): void {
    if (this.closed || !this.wsUrl) return;
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.wsUrl);
      this.ws = socket;
    } catch {
      this.scheduleWsReconnect();
      return;
    }

    socket.on("open", () => {
      if (this.closed) {
        socket.close();
        return;
      }
      this.wsReconnectDelay = 1000;
      const activeAddrs = this.store
        .all()
        .filter((i) => !this.isClosed(i) || this.closedAge(i) < DAY)
        .map((i) => i.depositAddress);
      this.trackedAddresses.clear();
      for (const addr of activeAddrs) this.trackedAddresses.add(addr);
      if (activeAddrs.length > 0) {
        try {
          socket.send(
            JSON.stringify({
              action: "subscribe",
              topic: "confirmation",
              options: { accounts: activeAddrs },
            })
          );
          this.wsSubscribed = true;
        } catch {
          this.wsSubscribed = false;
        }
      }
    });

    socket.on("message", (data) => {
      const text = typeof data === "string" ? data : data.toString("utf8");
      try {
        const msg = JSON.parse(text) as {
          topic?: string;
          message?: {
            block?: { subtype?: string; link_as_account?: string };
          };
        };
        if (msg.topic !== "confirmation") return;
        const dest = msg.message?.block?.link_as_account;
        if (msg.message?.block?.subtype === "send" && typeof dest === "string") {
          const inv = this.store.getByAddress(normalizeNanoAddress(dest));
          if (inv && !this.queuedByWs.has(inv.id)) {
            // One queued recheck covers any number of notices that arrive before it runs.
            this.queuedByWs.add(inv.id);
            void this.withInvoiceLock(inv.id, async () => {
              this.queuedByWs.delete(inv.id);
              if (!this.closed) await this.recheckInvoiceLocked(inv.id);
            }).catch((err) => this.logError(`recheck of ${inv.id}`, err));
          }
        }
      } catch {
        // Ignore malformed WS frame
      }
    });

    socket.on("close", () => {
      this.ws = null;
      this.wsSubscribed = false;
      this.scheduleWsReconnect();
    });

    socket.on("error", () => {
      // close event handles reconnect
    });
  }

  private scheduleWsReconnect(): void {
    if (this.closed || !this.wsUrl || this.wsReconnectTimer) return;
    const delay = this.wsReconnectDelay;
    this.wsReconnectDelay = Math.min(30_000, this.wsReconnectDelay * 2);
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = null;
      this.connectWs();
    }, delay);
    this.wsReconnectTimer.unref?.();
  }

  private withInvoiceLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.invoiceLocks.get(id) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const chain = next.catch(() => {});
    this.invoiceLocks.set(id, chain);
    return next.finally(() => {
      if (this.invoiceLocks.get(id) === chain) {
        this.invoiceLocks.delete(id);
      }
    });
  }

  /** One POST to one node. Throws on network errors, non-2xx replies and non-object JSON. */
  private async callRpc(url: string, body: Record<string, unknown>): Promise<RpcReply> {
    if (this.closed) throw new Error("Settler closed");
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.rpcTimeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`RPC HTTP ${res.status}`);
      }
      const parsed: unknown = await res.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("RPC returned non-object JSON");
      }
      return parsed as RpcReply;
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(controller);
    }
  }

  /** Asks each node in turn until `read` accepts a reply. An error reply is never "no data". */
  private async firstValid<T>(
    urls: string[],
    read: (url: string) => Promise<T>
  ): Promise<T> {
    let lastError: unknown = new Error("RPC request failed");
    for (const url of urls) {
      if (this.closed) throw new Error("Settler closed");
      try {
        return await read(url);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async getWork(rootHex: string, kind: "receive" | "sweep"): Promise<string> {
    const threshold = this.devPow
      ? DEV_POW_THRESHOLD
      : kind === "sweep"
        ? WORK_THRESHOLD_SEND
        : WORK_THRESHOLD_RECEIVE;
    try {
      return await this.firstValid(this.workUrls, async (url) => {
        const res = await this.callRpc(url, { action: "work_generate", hash: rootHex });
        if (typeof res.work !== "string" || !isValidWork(rootHex, res.work, threshold)) {
          throw new Error(
            typeof res.error === "string"
              ? `work_generate failed: ${res.error}`
              : "work_generate returned work below the required threshold"
          );
        }
        return res.work.toLowerCase();
      });
    } catch (err) {
      if (!this.devPow || this.closed) throw err;
      return generateLocalDevWork(rootHex);
    }
  }

  /**
   * Account state from the last block that a quorum of nodes confirms. The block's hash and
   * signature are checked here and only its own balance and representative are used. Nothing
   * else may set a balance: one node can invent a block, or accept a block of ours that the
   * network refuses.
   */
  private async fetchAccountState(address: string): Promise<AccountState> {
    const block = await this.rpc.getFrontier(address);
    if (!block) {
      return { opened: false, frontier: ZERO_HASH, balanceRaw: 0n, representative: address };
    }
    return {
      opened: true,
      frontier: block.hash,
      balanceRaw: block.balanceRaw,
      // An account opened by an epoch block has no representative yet.
      representative: addressKey(block.representative) === ZERO_HASH ? address : block.representative,
      block,
    };
  }

  /**
   * Called when a quorum says that the account was never opened although blocks of ours are
   * recorded: a node must have claimed falsely to have accepted them. They are forgotten once
   * a quorum does not know them either, so that the money can be pocketed after all. That is
   * safe even if one turned up later: every one of them descends from the account's first
   * block, only one first block can ever be confirmed, and a payment can be received once.
   */
  private async forgetFalseBlocks(invoice: InvoiceRecord): Promise<void> {
    const hashes = new Set([
      ...invoice.receiveHashes,
      ...Object.values(invoice.pocketedByTx ?? {}),
      ...(invoice.sweepHashes ?? []),
      ...(invoice.sweepHash ? [invoice.sweepHash] : []),
    ]);
    if (hashes.size === 0) return;
    for (const hash of hashes) {
      const seen = await this.rpc.holders(hash);
      if (seen.missing < this.rpc.quorum) {
        throw new Error(
          `${invoice.depositAddress} is reported as unused although ${hash} is recorded for it`
        );
      }
    }
    this.store.commit(invoice, () => {
      if (this.needsLegacyBase(invoice)) invoice.legacyReceivedBaseRaw = invoice.receivedRaw;
      invoice.receiveHashes = [];
      delete invoice.pocketedByTx;
      delete invoice.sweepHash;
      delete invoice.sweepHashes;
      delete invoice.sweptAt;
      if (invoice.status === "swept") invoice.status = "paid";
      invoice.needsSettlement = true;
    });
    this.logError(
      `settling ${invoice.id}`,
      "blocks recorded earlier never reached the network and will be made again"
    );
  }

  private async verifyPayment(hash: string, publicKey: string): Promise<bigint | "invalid" | null> {
    const key = `${publicKey}:${hash}`;
    const cached = this.verifiedPayments.get(key);
    if (cached !== undefined) return cached;
    const amount = await this.rpc.verifyPayment(hash, publicKey);
    if (typeof amount === "bigint") this.verifiedPayments.set(key, amount);
    return amount;
  }

  /** Records the effect of a block the network accepted, together with its webhook event. */
  private applyPendingBlock(invoice: InvoiceRecord): void {
    const pending = invoice.pendingBlock;
    if (!pending) return;
    this.store.commit(invoice, () => {
      delete invoice.pendingBlock;
      if (pending.kind === "receive") {
        if (!invoice.receiveHashes.includes(pending.hash)) invoice.receiveHashes.push(pending.hash);
        (invoice.pocketedByTx ??= {})[pending.source!] = pending.hash;
      } else {
        this.recordSweep(invoice, pending.hash);
      }
    });
    this.webhooks.kick();
  }

  private recordSweep(invoice: InvoiceRecord, hash: string): void {
    invoice.sweepHash = hash;
    if (invoice.status === "paid") invoice.status = "swept";
    const sweepHashes = (invoice.sweepHashes ??= []);
    if (sweepHashes.includes(hash)) return;
    sweepHashes.push(hash);
    invoice.sweptAt = this.nowSeconds();
    this.webhooks.enqueue("invoice.swept", invoice);
  }

  /**
   * Finishes the saved block: one just signed (`isNew`), or one left over from a lost reply or
   * a crash. Success is recorded only once a quorum confirms the block. Throws while its fate
   * is unknown; until then only this exact block is sent again.
   *
   * A block is dropped, so that another one may be signed, in two cases:
   *  - another block follows `pending.previous` in the chain that a quorum confirms, or
   *  - it was refused (see VerifiedRpc.broadcast).
   * Signing again cannot pay twice, even if the dropped block should turn up later:
   *  - A new block on the same previous block excludes the old one, because the network confirms
   *    only one successor of a block. On a later previous block, the old one is shut out already.
   *    If the old one is confirmed first, the new one is refused and the next pass starts from
   *    the chain that contains the old one.
   *  - A receive names its payment, and the network lets a payment be received only once.
   *  - A sweep moves what the account holds, always to our own cold address.
   */
  private async resolvePendingBlock(invoice: InvoiceRecord, isNew = false): Promise<void> {
    const pending = invoice.pendingBlock;
    if (!pending) return;
    if (!isNew) {
      if ((await this.rpc.holders(pending.hash)).confirmed >= this.rpc.quorum) {
        this.applyPendingBlock(invoice);
        return;
      }
      const place = await this.rpc
        .placeInChain(invoice.depositAddress, pending.hash, pending.block.previous.toUpperCase())
        .catch(() => "open" as const);
      if (place === "included") {
        this.applyPendingBlock(invoice);
        return;
      }
      if (place === "shut out") {
        this.dropPendingBlock(invoice);
        return;
      }
    }
    const { outcome, error } = await this.rpc.broadcast(
      pending.block as SignedStateBlock,
      pending.hash,
      pending.kind === "sweep" ? "send" : "receive"
    );
    if (outcome === "accepted") {
      this.applyPendingBlock(invoice);
      return;
    }
    if (outcome === "rejected") {
      this.dropPendingBlock(invoice);
      throw new Error(`${pending.kind} block for ${invoice.id} was rejected: ${error}`);
    }
    throw new Error(
      `${pending.kind} block ${pending.hash} for ${invoice.id} has an unknown status (${error}); the same block will be sent again`
    );
  }

  private dropPendingBlock(invoice: InvoiceRecord): void {
    this.store.commit(invoice, () => {
      delete invoice.pendingBlock;
    });
  }

  /**
   * Saves the signed block and its hash first, then broadcasts it. Refuses a block that is
   * recorded and confirmed already: nodes that lag behind returned an outdated last block. (No
   * other invoice can have the same block, because the hash covers the account and every invoice
   * has its own.)
   */
  private async submit(
    invoice: InvoiceRecord,
    kind: "receive" | "sweep",
    block: SignedStateBlock,
    source?: string
  ): Promise<string> {
    const hash = computeStateBlockHash(block);
    if (!hash) throw new Error("Could not hash the signed block");
    if (
      (invoice.receiveHashes.includes(hash) || invoice.sweepHashes?.includes(hash)) &&
      (await this.rpc.holders(hash)).confirmed >= this.rpc.quorum
    ) {
      throw new Error(`${kind} block ${hash} for ${invoice.id} exists already; the RPC nodes lag behind`);
    }
    this.store.commit(invoice, () => {
      invoice.pendingBlock = { kind, hash, block, ...(source ? { source } : {}) };
      invoice.needsSettlement = true;
    });
    await this.resolvePendingBlock(invoice, true);
    return hash;
  }

  /**
   * First account index that is safe to hand out. If the next one was already used, the state
   * file was lost or restored from an old backup: skip past the used range plus a margin.
   */
  public async findUnusedAccountIndex(): Promise<number> {
    const start = this.store.peekNextAccountIndex();
    const used = async (index: number) => {
      const { address, publicKey } = this.wallet.deriveDepositAddress(index);
      try {
        return await this.rpc.isAddressUsed(address, publicKey);
      } catch (err) {
        throw new AddressCheckError(
          `Cannot check that the deposit address is unused: ${err instanceof Error ? err.message : err}`
        );
      }
    };
    if (!(await used(start))) return start;
    for (let from = start + 1; from < start + MAX_RECOVERY_SCAN; from += RECOVERY_GAP) {
      const batch = await Promise.all(
        Array.from({ length: RECOVERY_GAP }, (_, i) => used(from + i))
      );
      if (!batch.includes(true)) return from + RECOVERY_GAP;
    }
    throw new AddressCheckError(
      `More than ${MAX_RECOVERY_SCAN} deposit addresses are already used; restore the original state file`
    );
  }

  /** Runs one pass; a call made while a pass is running joins it instead of starting another. */
  public reconcileActiveInvoices(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.reconcilePass ??= this.runReconcilePass().finally(() => {
      this.reconcilePass = null;
    });
    return this.reconcilePass;
  }

  private async runReconcilePass(): Promise<void> {
    const now = this.nowSeconds();
    const active: InvoiceRecord[] = [];
    const closed: InvoiceRecord[] = [];
    for (const inv of this.store.all()) {
      if (!this.isClosed(inv)) active.push(inv);
      else {
        const last = this.lastClosedCheck.get(inv.id);
        if (last === undefined || now - last >= closedCheckInterval(this.closedAge(inv))) {
          closed.push(inv);
        }
      }
    }
    // Longest-waiting first, and only a few per pass, so old invoices cannot starve new ones.
    closed.sort(
      (a, b) =>
        (this.lastClosedCheck.get(a.id) ?? 0) - (this.lastClosedCheck.get(b.id) ?? 0) ||
        b.createdAt - a.createdAt
    );
    const queue = [...active, ...closed.slice(0, MAX_CLOSED_PER_PASS)];
    const worker = async () => {
      for (let inv = queue.shift(); inv && !this.closed; inv = queue.shift()) {
        try {
          await this.recheckInvoice(inv.id);
          if (this.isClosed(inv)) this.provenSettled.add(inv.id);
        } catch (err) {
          this.logError(`recheck of ${inv.id}`, err);
        }
        if (this.isClosed(inv)) {
          this.lastClosedCheck.set(inv.id, now);
          if (this.closedAge(inv) >= DAY) this.untrackAddress(inv.depositAddress);
        }
      }
    };
    await Promise.all(Array.from({ length: RECONCILE_CONCURRENCY }, worker));
    if (!this.closed) this.archiveOldInvoices();
  }

  private archiveOldInvoices(): void {
    if (this.archiveAfterDays <= 0) return;
    const undelivered = new Set(this.store.pendingDeliveries().map((d) => d.invoiceId));
    const ids = this.store
      .all()
      .filter(
        (i) =>
          this.isClosed(i) &&
          this.provenSettled.has(i.id) &&
          !undelivered.has(i.id) &&
          !this.invoiceLocks.has(i.id) &&
          this.closedAge(i) > this.archiveAfterDays * DAY
      )
      .map((i) => i.id);
    if (ids.length === 0) return;
    this.store.archive(ids);
    for (const id of ids) {
      this.lastClosedCheck.delete(id);
      this.provenSettled.delete(id);
    }
  }

  public recheckInvoice(invoiceId: string): Promise<InvoiceRecord | undefined> {
    return this.withInvoiceLock(invoiceId, async () => {
      if (this.closed) return this.store.get(invoiceId);
      return this.recheckInvoiceLocked(invoiceId);
    });
  }

  private async recheckInvoiceLocked(
    invoiceId: string,
    forceSweep = false
  ): Promise<InvoiceRecord | undefined> {
    const invoice = this.store.get(invoiceId);
    if (!invoice || this.closed) return undefined;
    const { publicKey } = this.wallet.deriveDepositAddress(invoice.accountIndex);

    // A problem with our own blocks or account must not stop new payments from being noticed.
    let settleError: unknown;
    try {
      await this.resolvePendingBlock(invoice);
    } catch (err) {
      settleError = err;
    }

    const open = invoice.status === "pending" || invoice.status === "partial";
    const listed = await this.rpc.listReceivable(
      invoice.depositAddress,
      50,
      // Before an invoice expires, every node gets the chance to show a payment.
      open && this.nowSeconds() >= invoice.expiresAt
    );
    let state: AccountState | undefined;
    try {
      const found = await this.fetchAccountState(invoice.depositAddress);
      if (!found.opened) await this.forgetFalseBlocks(invoice);
      state = found;
    } catch (err) {
      settleError ??= err;
    }

    // Totals from before payments were tracked one by one may contain any payment.
    const hasOldTotal = invoice.legacyReceivedBaseRaw !== undefined || this.needsLegacyBase(invoice);
    const payments: Payment[] = [];
    let unconfirmed = 0;
    for (const [hash, votes] of listed) {
      const receivable = votes >= this.rpc.quorum;
      // Counted before and not listed by enough nodes: it may have been pocketed long ago, also
      // by a version that did not record that. One node's list is no reason to do it again.
      if (!receivable && (invoice.receivedByTx?.[hash] || hasOldTotal)) continue;
      const receiveHash = invoice.pocketedByTx?.[hash];
      if (receiveHash) {
        if (!receivable) continue;
        // A quorum lists it although we pocketed it: their lists are stale, or our receive
        // block never reached the network.
        const seen = await this.rpc.holders(receiveHash);
        if (seen.missing < this.rpc.quorum) continue;
        this.store.commit(invoice, () => {
          delete invoice.pocketedByTx![hash];
          invoice.receiveHashes = invoice.receiveHashes.filter((h) => h !== receiveHash);
          invoice.needsSettlement = true;
        });
      }
      const amountRaw = await this.verifyPayment(hash, publicKey);
      if (amountRaw === null) {
        unconfirmed++;
        if (!this.reportedPayments.has(hash)) {
          if (this.reportedPayments.size >= 1000) this.reportedPayments.clear();
          this.reportedPayments.add(hash);
          this.logError(
            `counting payment ${hash} for ${invoice.id}`,
            `listed by ${votes} node(s), but fewer than the ${this.rpc.quorum} needed confirm it so far`
          );
        }
      } else if (amountRaw !== "invalid") {
        payments.push({ hash, amountRaw, receivable });
      }
    }
    const seenAt = new Map<string, number>();
    const now = this.nowSeconds();
    await Promise.all(
      payments.map(async ({ hash }) => {
        if (invoice.receivedAtByTx?.[hash] !== undefined) return;
        // Noticed before the invoice expired, so it is on time whatever the nodes say.
        const at = now < invoice.expiresAt ? now : ((await this.rpc.seenAt(hash)) ?? now);
        seenAt.set(hash, Math.min(at, now));
      })
    );
    if (this.closed) return invoice;

    this.recordPayments(invoice, payments, seenAt, unconfirmed, state);

    if (settleError !== undefined) throw settleError;
    if (state) await this.pocketAndSweepLocked(invoice, payments, state, publicKey, forceSweep);
    return invoice;
  }

  /** Swept before per-payment tracking existed, so its total cannot be split into payments. */
  private needsLegacyBase(invoice: InvoiceRecord): boolean {
    return (
      Boolean(invoice.sweepHash) &&
      invoice.legacyReceivedBaseRaw === undefined &&
      Object.keys(invoice.receivedByTx ?? {}).length === 0 &&
      BigInt(invoice.receivedRaw) > 0n
    );
  }

  /** Updates totals and status and queues the matching webhook events, all in one save. */
  private recordPayments(
    invoice: InvoiceRecord,
    payments: Payment[],
    firstSeen: Map<string, number>,
    unconfirmed: number,
    state: AccountState | undefined
  ): void {
    const now = this.nowSeconds();
    const sumTracked = () => {
      let total = UINT_RE.test(invoice.legacyReceivedBaseRaw ?? "")
        ? BigInt(invoice.legacyReceivedBaseRaw!)
        : 0n;
      for (const amount of Object.values(invoice.receivedByTx ?? {})) total += BigInt(amount);
      return total;
    };
    const prevReceived = BigInt(invoice.receivedRaw);
    // Swept before per-payment tracking existed: keep the old total as a fixed base, once.
    const needsLegacyBase = this.needsLegacyBase(invoice);
    // A sweep from an older version whose reply was lost: the account's last block proves it.
    const lostSweep =
      invoice.status === "paid" &&
      !invoice.sweepHash &&
      this.sweepTo !== undefined &&
      state?.block !== undefined &&
      state.balanceRaw === 0n &&
      state.block.link === addressKey(this.sweepTo)
        ? state.block.hash
        : undefined;

    // Listed again by a quorum, but part of a total from before payments were tracked: that one
    // still has to be pocketed and must not be counted a second time.
    const inOldTotal = (hash: string) =>
      (needsLegacyBase || invoice.legacyReceivedBaseRaw !== undefined) &&
      invoice.receivedByTx?.[hash] === undefined &&
      invoice.txHashes.includes(hash);

    const changesPayments = payments.some(
      (p) =>
        (invoice.receivedByTx?.[p.hash] !== p.amountRaw.toString() && !inOldTotal(p.hash)) ||
        !invoice.txHashes.includes(p.hash) ||
        !invoice.needsSettlement
    );
    // Funds that reached the account without being listed first (pocketed by another wallet that
    // shares the seed). A quorum confirms the block this comes from, see fetchAccountState.
    const ownBalance = state?.balanceRaw ?? 0n;
    const mayExpire =
      state !== undefined &&
      (unconfirmed === 0 || now >= invoice.expiresAt + EXPIRY_HOLD_SECONDS);
    const open = invoice.status === "pending" || invoice.status === "partial";
    if (
      !needsLegacyBase &&
      !lostSweep &&
      !changesPayments &&
      ownBalance <= prevReceived &&
      sumTracked() <= prevReceived &&
      !(open && now >= invoice.expiresAt && mayExpire)
    ) {
      return;
    }

    this.store.commit(invoice, () => {
      if (needsLegacyBase) invoice.legacyReceivedBaseRaw = prevReceived.toString();
      const byTx = (invoice.receivedByTx ??= {});
      const seenAt = (invoice.receivedAtByTx ??= {});
      for (const p of payments) {
        if (!inOldTotal(p.hash)) byTx[p.hash] = p.amountRaw.toString();
        if (!invoice.txHashes.includes(p.hash)) invoice.txHashes.push(p.hash);
        seenAt[p.hash] ??= firstSeen.get(p.hash) ?? now;
        invoice.needsSettlement = true;
      }
      // Payments are counted once per block hash. Balance and pending are never added up, so a
      // stale list cannot count a payment twice.
      const tracked = sumTracked();
      const known = tracked > prevReceived ? tracked : prevReceived;
      const total = ownBalance > known ? ownBalance : known;
      const required = BigInt(invoice.amountRaw);
      if (total !== prevReceived) {
        invoice.receivedRaw = total.toString();
        invoice.receivedXno = rawToXno(total);
        invoice.overpaidRaw = total > required ? (total - required).toString() : "0";
      }

      // Judge lateness by when the nodes saw the payment, not by when we noticed it.
      let onTime = total;
      if (now >= invoice.expiresAt) onTime -= total - known;
      for (const [hash, at] of Object.entries(seenAt)) {
        if (at > invoice.expiresAt) onTime -= BigInt(byTx[hash] ?? "0");
      }

      if (total >= required) {
        if (invoice.status === "expired") {
          if (!invoice.latePayment) {
            invoice.latePayment = true;
            invoice.paidAt ??= now;
            this.webhooks.enqueue("invoice.late_payment", invoice);
          } else if (total > prevReceived) {
            this.webhooks.enqueue("invoice.extra_payment", invoice);
          }
        } else if (open && onTime < required && now >= invoice.expiresAt) {
          invoice.status = "expired";
          this.webhooks.enqueue("invoice.expired", invoice);
          invoice.latePayment = true;
          invoice.paidAt = now;
          this.webhooks.enqueue("invoice.late_payment", invoice);
        } else if (open) {
          invoice.status = "paid";
          invoice.paidAt = now;
          this.webhooks.enqueue("invoice.paid", invoice);
        } else if (total > prevReceived) {
          this.webhooks.enqueue("invoice.extra_payment", invoice);
        }
      } else if (open && now >= invoice.expiresAt && mayExpire) {
        invoice.status = "expired";
        this.webhooks.enqueue("invoice.expired", invoice);
      } else if (open && total > prevReceived) {
        invoice.status = "partial";
        this.webhooks.enqueue("invoice.partial", invoice);
      } else if (total > prevReceived) {
        this.webhooks.enqueue("invoice.extra_payment", invoice);
      }
      if (lostSweep) this.recordSweep(invoice, lostSweep);
    });
    this.webhooks.kick();
  }

  /** Pockets and sweeps whatever is on the address now, also for a partly paid invoice. */
  public sweepInvoice(invoiceId: string): Promise<InvoiceRecord | undefined> {
    if (!this.sweepTo) {
      return Promise.reject(new Error("Cold sweep is not configured (--sweep-to)"));
    }
    return this.withInvoiceLock(invoiceId, async () => {
      if (this.closed) return this.store.get(invoiceId);
      return this.recheckInvoiceLocked(invoiceId, true);
    });
  }

  private async pocketAndSweepLocked(
    invoice: InvoiceRecord,
    payments: Payment[],
    initialState: AccountState,
    publicKey: string,
    forceSweep: boolean
  ): Promise<void> {
    let state = initialState;

    for (const payment of payments) {
      if (this.closed) return;
      if (!payment.receivable) continue;
      const work = await this.getWork(state.opened ? state.frontier : publicKey, "receive");
      const signed = this.wallet.signReceive(invoice.accountIndex, {
        walletBalanceRaw: state.balanceRaw.toString(),
        representativeAddress: state.representative,
        frontier: state.frontier,
        transactionHash: payment.hash,
        amountRaw: payment.amountRaw.toString(),
        work,
      });
      const balanceRaw = state.balanceRaw + payment.amountRaw;
      if (signed.balance !== balanceRaw.toString()) {
        throw new Error("Refusing to send a receive block with an unexpected balance");
      }
      const hash = await this.submit(invoice, "receive", signed, payment.hash);
      state = { opened: true, frontier: hash, balanceRaw, representative: state.representative };
    }

    const shouldSweep =
      forceSweep ||
      invoice.status === "paid" ||
      invoice.status === "swept" ||
      invoice.status === "expired";
    if (this.sweepTo && shouldSweep && !this.closed && state.opened && state.balanceRaw > 0n) {
      const work = await this.getWork(state.frontier, "sweep");
      const signedSweep = this.wallet.signSend(invoice.accountIndex, {
        walletBalanceRaw: state.balanceRaw.toString(),
        toAddress: this.sweepTo,
        representativeAddress: state.representative,
        frontier: state.frontier,
        amountRaw: state.balanceRaw.toString(),
        work,
      });
      await this.submit(invoice, "sweep", signedSweep);
    }

    if (invoice.needsSettlement) {
      this.store.commit(invoice, () => {
        delete invoice.needsSettlement;
      });
    }
  }

  public async close(): Promise<void> {
    this.closed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.terminate();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    this.wsSubscribed = false;
    for (const c of this.activeControllers) c.abort();
    this.activeControllers.clear();
    if (this.reconcilePass) await this.reconcilePass.catch(() => {});
    if (this.invoiceLocks.size > 0) {
      await Promise.allSettled(Array.from(this.invoiceLocks.values()));
    }
  }
}
