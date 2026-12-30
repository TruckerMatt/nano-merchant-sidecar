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
import { tools } from "./nano-web";
import {
  addressKey,
  isDefiniteRejection,
  LegacyBlockError,
  verifyStateBlockInfo,
  ZERO_HASH,
  type BroadcastOutcome,
  type VerifiedStateBlock,
} from "./state-block";
import type { InvoiceStore } from "./store";
import {
  HEX_64_RE,
  isValidNanoAddress,
  normalizeNanoAddress,
  rawToXno,
  UINT_RE,
  type InvoiceRecord,
  type PendingBlockRecord,
} from "./types";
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

type RpcReply = Record<string, unknown>;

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
  receivedAt: number;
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
}

export class InvoiceSettler {
  private readonly wallet: HdMerchantWallet;
  private readonly store: InvoiceStore;
  private readonly webhooks: WebhookDispatcher;
  private readonly rpcUrls: string[];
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
  private readonly rpcQuorum: number;
  private readonly archiveAfterDays: number;
  private readonly verifiedPayments = new Map<string, Payment>();
  private readonly lastClosedCheck = new Map<string, number>();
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
    this.rpcUrls = [
      ...new Set(
        options.rpcUrl
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      ),
    ];
    if (this.rpcUrls.length === 0) {
      throw new Error("At least one Nano RPC URL is required");
    }
    const quorum = options.rpcQuorum ?? Math.min(2, this.rpcUrls.length);
    if (!Number.isInteger(quorum) || quorum < 1 || quorum > this.rpcUrls.length) {
      throw new Error("rpcQuorum must be between 1 and the number of distinct RPC URLs");
    }
    this.rpcQuorum = quorum;
    const archiveDays = options.archiveAfterDays ?? 0;
    if (!Number.isFinite(archiveDays) || archiveDays < 0) {
      throw new Error("archiveAfterDays must be >= 0");
    }
    this.archiveAfterDays = archiveDays;
    this.workUrls = (options.workUrl ?? options.rpcUrl)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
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

  private async fetchVerifiedBlock(url: string, hash: string): Promise<VerifiedStateBlock> {
    return verifyStateBlockInfo(await this.fetchBlockInfo(url, hash), hash);
  }

  private fetchBlockInfo(url: string, hash: string): Promise<RpcReply> {
    return this.callRpc(url, { action: "block_info", json_block: "true", hash });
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
   * Account state proven by the frontier block itself: the block's hash is recomputed here and
   * only its own balance and representative are used, never the ones in account_info.
   */
  private fetchAccountState(
    address: string,
    publicKey: string,
    knownOpened: boolean
  ): Promise<AccountState> {
    return this.firstValid(this.rpcUrls, async (url) => {
      const info = await this.callRpc(url, { action: "account_info", account: address });
      if (typeof info.error === "string") {
        if (/account not found/i.test(info.error) && !knownOpened) {
          return {
            opened: false,
            frontier: ZERO_HASH,
            balanceRaw: 0n,
            representative: address,
          };
        }
        throw new Error(`account_info failed: ${info.error}`);
      }
      if (typeof info.frontier !== "string" || !HEX_64_RE.test(info.frontier)) {
        throw new Error("account_info returned no valid frontier");
      }
      const block = await this.fetchVerifiedBlock(url, info.frontier);
      if (block.accountKey !== publicKey) {
        throw new Error("account_info returned the frontier of another account");
      }
      return {
        opened: true,
        frontier: block.hash,
        balanceRaw: block.balanceRaw,
        representative: block.representative,
        block,
      };
    });
  }

  /** True when the block carries our own signature, so it cannot have been invented by a node. */
  private isSignedBy(publicKey: string, block: VerifiedStateBlock): boolean {
    if (!block.signature) return false;
    try {
      return tools.verifyBlock(publicKey, {
        account: block.account,
        previous: block.previous,
        representative: block.representative,
        balance: block.balanceRaw.toString(),
        link: block.link,
        signature: block.signature,
      } as Parameters<typeof tools.verifyBlock>[1]);
    } catch {
      return false;
    }
  }

  private async readReceivables(url: string, address: string, count: number): Promise<string[]> {
    const data = await this.callRpc(url, {
      action: "receivable",
      account: address,
      count,
      source: "true",
      include_only_confirmed: "true",
    });
    if (typeof data.error === "string") {
      // Some nodes answer this for an address that has never been used.
      if (/account not found/i.test(data.error)) return [];
      throw new Error(`receivable failed: ${data.error}`);
    }
    if (data.blocks === "") return [];
    if (!data.blocks || typeof data.blocks !== "object") {
      throw new Error("receivable returned no block list");
    }
    const hashes = Array.isArray(data.blocks) ? data.blocks : Object.keys(data.blocks);
    if (!hashes.every((h) => typeof h === "string" && HEX_64_RE.test(h))) {
      throw new Error("receivable returned a malformed block list");
    }
    return (hashes as string[]).map((h) => h.toUpperCase());
  }

  /**
   * Confirms one incoming payment on `rpcQuorum` nodes. The recipient and amount come from
   * hash-verified blocks. Returns "invalid" for something that can never be a payment to us
   * and null while too few nodes confirm it.
   */
  private async verifyPayment(
    hash: string,
    publicKey: string
  ): Promise<Payment | "invalid" | null> {
    const cached = this.verifiedPayments.get(hash);
    if (cached) return cached;
    let receivedAt = this.nowSeconds();
    let amountRaw: bigint | undefined;
    let confirmations = 0;
    let legacyClaims = 0;
    const legacyVotes = new Map<string, number>();

    for (const url of this.rpcUrls) {
      if (this.closed) return null;
      try {
        const info = await this.fetchBlockInfo(url, hash);
        const block = verifyStateBlockInfo(info, hash);
        if (block.link !== publicKey || block.previous === ZERO_HASH) return "invalid";
        if (info.confirmed !== true && info.confirmed !== "true") continue;
        confirmations++;
        const seen = Number(info.local_timestamp);
        if (Number.isSafeInteger(seen) && seen > 0) receivedAt = Math.min(receivedAt, seen);
        if (amountRaw === undefined) {
          try {
            const prev = await this.fetchVerifiedBlock(url, block.previous);
            if (prev.accountKey !== block.accountKey || prev.balanceRaw <= block.balanceRaw) {
              return "invalid";
            }
            amountRaw = prev.balanceRaw - block.balanceRaw;
          } catch (err) {
            if (!(err instanceof LegacyBlockError)) throw err;
            // The sender's previous block predates state blocks, so the amount cannot be
            // derived and the nodes must agree on it. A wrong amount cannot lose funds: our
            // receive block never lowers the balance, and the network refuses any amount but
            // the real one.
            if (
              info.subtype === "send" &&
              typeof info.amount === "string" &&
              /^[1-9]\d*$/.test(info.amount)
            ) {
              legacyVotes.set(info.amount, (legacyVotes.get(info.amount) ?? 0) + 1);
            }
          }
        }
        if (confirmations >= this.rpcQuorum && amountRaw !== undefined) break;
      } catch (err) {
        // A pre-2018 send block cannot be verified. Give up on it only if every node says so.
        if (err instanceof LegacyBlockError) legacyClaims++;
      }
    }
    if (legacyClaims === this.rpcUrls.length) return "invalid";
    if (amountRaw === undefined) {
      const agreed = [...legacyVotes].find(([, votes]) => votes >= this.rpcQuorum);
      if (agreed) amountRaw = BigInt(agreed[0]);
    }
    if (amountRaw === undefined || confirmations < this.rpcQuorum) return null;
    const payment: Payment = { hash, amountRaw, receivedAt };
    this.verifiedPayments.set(hash, payment);
    return payment;
  }

  /** Looks for a block by hash. False means every node answered that it does not know it. */
  private async blockExists(hash: string): Promise<boolean | "unknown"> {
    let missing = 0;
    for (const url of this.rpcUrls) {
      try {
        const info = await this.fetchBlockInfo(url, hash);
        if (typeof info.error === "string") {
          if (/block not found/i.test(info.error)) missing++;
          continue;
        }
        verifyStateBlockInfo(info, hash);
        return true;
      } catch {
        // Try the next node
      }
    }
    return missing === this.rpcUrls.length ? false : "unknown";
  }

  /**
   * Broadcasts a block whose hash is already saved. Only a refusal by every node counts as
   * rejected; a lost reply or "Old block" is looked up by our own hash first.
   */
  private async broadcast(pending: PendingBlockRecord): Promise<{
    outcome: BroadcastOutcome;
    error: string;
  }> {
    let refusals = 0;
    let accepted = false;
    let error = "no RPC node answered";
    // Every node gets the same block, so one node cannot silently keep it to itself.
    for (const url of this.rpcUrls) {
      try {
        const reply = await this.callRpc(url, {
          action: "process",
          json_block: "true",
          subtype: pending.kind === "sweep" ? "send" : "receive",
          block: pending.block,
        });
        if (typeof reply.hash === "string" && reply.hash.toUpperCase() === pending.hash) {
          accepted = true;
          continue;
        }
        error = typeof reply.error === "string" ? reply.error : "unexpected process reply";
        if (typeof reply.error === "string" && isDefiniteRejection(reply.error)) refusals++;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    if (accepted || (await this.blockExists(pending.hash)) === true) {
      return { outcome: "accepted", error: "" };
    }
    return { outcome: refusals === this.rpcUrls.length ? "rejected" : "unknown", error };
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
    const sweepHashes = (invoice.sweepHashes ??= []);
    if (!sweepHashes.includes(hash)) sweepHashes.push(hash);
    invoice.sweptAt = this.nowSeconds();
    if (invoice.status === "paid") invoice.status = "swept";
    this.webhooks.enqueue("invoice.swept", invoice);
  }

  /**
   * Finishes the saved block: one just signed (`isNew`), or one left over from a lost reply or
   * a crash. Throws while its fate is unknown, and never replaces it with a different block.
   */
  private async resolvePendingBlock(invoice: InvoiceRecord, isNew = false): Promise<void> {
    const pending = invoice.pendingBlock;
    if (!pending) return;
    let outcome: BroadcastOutcome = "accepted";
    let error = "";
    if (isNew || (await this.blockExists(pending.hash)) !== true) {
      ({ outcome, error } = await this.broadcast(pending));
    }
    if (outcome === "accepted") {
      this.applyPendingBlock(invoice);
      return;
    }
    if (outcome === "rejected") {
      this.store.commit(invoice, () => {
        delete invoice.pendingBlock;
      });
      throw new Error(`${pending.kind} block for ${invoice.id} was rejected: ${error}`);
    }
    throw new Error(
      `${pending.kind} block ${pending.hash} for ${invoice.id} has an unknown status (${error}); the same block will be sent again`
    );
  }

  /** Saves the signed block and its hash first, then broadcasts it. */
  private async submit(
    invoice: InvoiceRecord,
    kind: "receive" | "sweep",
    block: SignedStateBlock,
    source?: string
  ): Promise<string> {
    const hash = computeStateBlockHash(block);
    if (!hash) throw new Error("Could not hash the signed block");
    this.store.commit(invoice, () => {
      invoice.pendingBlock = { kind, hash, block, ...(source ? { source } : {}) };
      invoice.needsSettlement = true;
    });
    await this.resolvePendingBlock(invoice, true);
    return hash;
  }

  /** Checks one address on up to `rpcQuorum` nodes: any sign of use means it must not be reused. */
  private async isAddressUsed(address: string): Promise<boolean> {
    let answers = 0;
    let lastError = "no RPC node answered";
    for (const url of this.rpcUrls) {
      if (answers >= this.rpcQuorum) break;
      try {
        const info = await this.callRpc(url, { action: "account_info", account: address });
        if (typeof info.error !== "string") {
          if (typeof info.frontier === "string") return true;
          throw new Error("malformed account_info reply");
        }
        if (!/account not found/i.test(info.error)) throw new Error(info.error);
        if ((await this.readReceivables(url, address, 1)).length > 0) return true;
        answers++;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    if (answers === 0) {
      throw new AddressCheckError(`Cannot check that the deposit address is unused: ${lastError}`);
    }
    return false;
  }

  /**
   * First account index that is safe to hand out. If the next one was already used, the state
   * file was lost or restored from an old backup: skip past the used range plus a margin.
   */
  public async findUnusedAccountIndex(): Promise<number> {
    const start = this.store.peekNextAccountIndex();
    const used = (index: number) =>
      this.isAddressUsed(this.wallet.deriveDepositAddress(index).address);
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
          !undelivered.has(i.id) &&
          !this.invoiceLocks.has(i.id) &&
          this.closedAge(i) > this.archiveAfterDays * DAY
      )
      .map((i) => i.id);
    if (ids.length === 0) return;
    this.store.archive(ids);
    for (const id of ids) this.lastClosedCheck.delete(id);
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

    const listed = await this.firstValid(this.rpcUrls, (url) =>
      this.readReceivables(url, invoice.depositAddress, 50)
    );
    let state: AccountState | undefined;
    try {
      state = await this.fetchAccountState(
        invoice.depositAddress,
        publicKey,
        invoice.receiveHashes.length > 0
      );
    } catch (err) {
      settleError ??= err;
    }

    const payments: Payment[] = [];
    let unconfirmed = 0;
    for (const hash of listed) {
      const receiveHash = invoice.pocketedByTx?.[hash];
      if (receiveHash) {
        // Already pocketed: the node's list is stale, unless our receive block was dropped.
        if ((await this.blockExists(receiveHash)) !== false) continue;
        this.store.commit(invoice, () => {
          delete invoice.pocketedByTx![hash];
          invoice.needsSettlement = true;
        });
      }
      const payment = await this.verifyPayment(hash, publicKey);
      if (payment === null) unconfirmed++;
      else if (payment !== "invalid") payments.push(payment);
    }
    if (this.closed) return invoice;

    this.recordPayments(invoice, payments, unconfirmed, state, publicKey);

    if (settleError !== undefined) throw settleError;
    if (state) await this.pocketAndSweepLocked(invoice, payments, state, publicKey, forceSweep);
    return invoice;
  }

  /** Updates totals and status and queues the matching webhook events, all in one save. */
  private recordPayments(
    invoice: InvoiceRecord,
    payments: Payment[],
    unconfirmed: number,
    state: AccountState | undefined,
    publicKey: string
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
    const needsLegacyBase =
      Boolean(invoice.sweepHash) &&
      invoice.legacyReceivedBaseRaw === undefined &&
      Object.keys(invoice.receivedByTx ?? {}).length === 0 &&
      prevReceived > 0n;
    // A sweep from an older version whose reply was lost: the account's last block proves it.
    const lostSweep =
      invoice.status === "paid" &&
      !invoice.sweepHash &&
      this.sweepTo !== undefined &&
      state?.block !== undefined &&
      state.balanceRaw === 0n &&
      state.block.link === addressKey(this.sweepTo) &&
      this.isSignedBy(publicKey, state.block)
        ? state.block.hash
        : undefined;

    const changesPayments = payments.some(
      (p) =>
        invoice.receivedByTx?.[p.hash] !== p.amountRaw.toString() ||
        !invoice.txHashes.includes(p.hash) ||
        !invoice.needsSettlement
    );
    // Funds that reached the account without being listed first (pocketed by another wallet that
    // shares the seed). They count only when the account's last block carries our signature.
    const ownBalance =
      state?.block && this.isSignedBy(publicKey, state.block) ? state.balanceRaw : 0n;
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
        if (!invoice.txHashes.includes(p.hash)) invoice.txHashes.push(p.hash);
        byTx[p.hash] = p.amountRaw.toString();
        seenAt[p.hash] ??= p.receivedAt;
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
        }
      } else if (open && now >= invoice.expiresAt && mayExpire) {
        invoice.status = "expired";
        this.webhooks.enqueue("invoice.expired", invoice);
      } else if (open && total > prevReceived) {
        invoice.status = "partial";
        this.webhooks.enqueue("invoice.partial", invoice);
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
