import WebSocket from "ws";
import { generateLocalDevWork, type HdMerchantWallet } from "./hd-wallet";
import type { InvoiceStore } from "./store";
import {
  HEX_16_RE,
  HEX_64_RE,
  isValidNanoAddress,
  normalizeNanoAddress,
  rawToXno,
  UINT_RE,
  type InvoiceRecord,
} from "./types";
import type { WebhookDispatcher } from "./webhooks";

const ZERO_HASH = "0".repeat(64);
const RETRIABLE_RPC_RE =
  /rate.?limit|too many|disabled|not allowed|not supported|unavailable|timeout|timed out|overloaded|connection error/i;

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
  private readonly settledWithoutSweep = new Set<string>();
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
    this.rpcUrls = options.rpcUrl
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (this.rpcUrls.length === 0) {
      throw new Error("At least one Nano RPC URL is required");
    }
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
        void this.reconcileActiveInvoices();
      }, this.pollIntervalMs);
      this.pollTimer.unref?.();
    }
    if (this.wsUrl) {
      this.connectWs();
    }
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
      } else {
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
        .getActiveInvoices()
        .filter((i) => this.sweepTo || !this.settledWithoutSweep.has(i.id))
        .map((i) => i.depositAddress);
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
          if (inv) {
            void this.recheckInvoice(inv.id);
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

  private async postRpc(
    urls: string[],
    body: Record<string, unknown>,
    preferredUrl?: string
  ): Promise<{ url: string; data: Record<string, unknown> }> {
    const orderedUrls = preferredUrl
      ? [preferredUrl, ...urls.filter((u) => u !== preferredUrl)]
      : urls;
    let lastError = "RPC request failed";
    for (let i = 0; i < orderedUrls.length; i++) {
      if (this.closed) throw new Error("Settler closed");
      const targetUrl = orderedUrls[i];
      const controller = new AbortController();
      this.activeControllers.add(controller);
      const timer = setTimeout(() => controller.abort(), this.rpcTimeoutMs);
      try {
        const res = await this.fetchImpl(targetUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          lastError = `RPC HTTP ${res.status}`;
          continue;
        }
        const parsed: unknown = await res.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          lastError = "RPC returned non-object JSON";
          continue;
        }
        const record = parsed as Record<string, unknown>;
        if (
          typeof record.error === "string" &&
          i < orderedUrls.length - 1 &&
          RETRIABLE_RPC_RE.test(record.error)
        ) {
          lastError = record.error;
          continue;
        }
        return { url: targetUrl, data: record };
      } catch (err) {
        lastError = err instanceof Error ? err.message : "RPC network error";
      } finally {
        clearTimeout(timer);
        this.activeControllers.delete(controller);
      }
    }
    throw new Error(lastError);
  }

  private async getWork(rootHex: string): Promise<string> {
    try {
      const { data: res } = await this.postRpc(this.workUrls, {
        action: "work_generate",
        hash: rootHex,
      });
      if (
        typeof res.work === "string" &&
        HEX_16_RE.test(res.work) &&
        res.work !== "0000000000000000"
      ) {
        return res.work.toLowerCase();
      }
    } catch (err) {
      if (!this.devPow || this.closed) throw err;
    }
    if (this.devPow) {
      return generateLocalDevWork(rootHex);
    }
    throw new Error("work_generate failed on configured RPC/work endpoints");
  }

  private async fetchAccountState(
    address: string,
    preferredUrl?: string
  ): Promise<{
    url: string;
    opened: boolean;
    frontier: string;
    balanceRaw: bigint;
    representative: string;
  }> {
    const { url, data: info } = await this.postRpc(
      this.rpcUrls,
      {
        action: "account_info",
        account: address,
        representative: "true",
      },
      preferredUrl
    );
    if (typeof info.error === "string") {
      if (/account not found/i.test(info.error)) {
        return {
          url,
          opened: false,
          frontier: ZERO_HASH,
          balanceRaw: 0n,
          representative: address,
        };
      }
      throw new Error(info.error);
    }
    return {
      url,
      opened: true,
      frontier: typeof info.frontier === "string" ? info.frontier.toUpperCase() : ZERO_HASH,
      balanceRaw:
        typeof info.balance === "string" && UINT_RE.test(info.balance)
          ? BigInt(info.balance)
          : 0n,
      representative:
        typeof info.representative === "string" && isValidNanoAddress(info.representative)
          ? normalizeNanoAddress(info.representative)
          : address,
    };
  }

  private async fetchConfirmedReceivables(
    address: string,
    preferredUrl?: string
  ): Promise<{
    url: string;
    items: Array<{ hash: string; amountRaw: bigint }>;
  }> {
    const { url, data } = await this.postRpc(
      this.rpcUrls,
      {
        action: "receivable",
        account: address,
        count: 50,
        source: "true",
        include_only_confirmed: "true",
      },
      preferredUrl
    );
    const blocksObj = data.blocks;
    if (!blocksObj || typeof blocksObj !== "object" || Array.isArray(blocksObj)) {
      return { url, items: [] };
    }
    const items: Array<{ hash: string; amountRaw: bigint }> = [];
    for (const [hash, entry] of Object.entries(blocksObj as Record<string, unknown>)) {
      if (!HEX_64_RE.test(hash) || !entry || typeof entry !== "object") continue;
      const amt = (entry as { amount?: unknown }).amount;
      if (typeof amt === "string" && UINT_RE.test(amt) && BigInt(amt) > 0n) {
        items.push({ hash: hash.toUpperCase(), amountRaw: BigInt(amt) });
      }
    }
    return { url, items };
  }

  public async reconcileActiveInvoices(): Promise<void> {
    if (this.closed) return;
    const active = this.store.getActiveInvoices();
    for (const inv of active) {
      if (this.closed) return;
      if (!this.sweepTo && this.settledWithoutSweep.has(inv.id)) continue;
      try {
        await this.recheckInvoice(inv.id);
      } catch {
        // Keep polling on transient RPC errors
      }
    }
  }

  public recheckInvoice(invoiceId: string): Promise<InvoiceRecord | undefined> {
    return this.withInvoiceLock(invoiceId, async () => {
      if (this.closed) return this.store.get(invoiceId);
      return this.recheckInvoiceLocked(invoiceId);
    });
  }

  private async recheckInvoiceLocked(invoiceId: string): Promise<InvoiceRecord | undefined> {
    const invoice = this.store.get(invoiceId);
    if (!invoice || this.closed) return undefined;

    // Fetch account_info FIRST, then receivable pinned to the SAME RPC node so an
    // in-flight pocket between calls can never double-count in (balance + pending).
    const state = await this.fetchAccountState(invoice.depositAddress);
    const { url: recUrl, items: receivables } = await this.fetchConfirmedReceivables(
      invoice.depositAddress,
      state.url
    );
    const sameNodeSnapshot = recUrl === state.url;

    const receivedByTx = (invoice.receivedByTx ??= {});
    const prevReceived = BigInt(invoice.receivedRaw);
    let dirty = false;

    // Persist an unattributed baseline ONCE when upgrading a legacy swept invoice
    // that predates per-tx receivedByTx tracking, so all future payments accumulate cleanly.
    if (
      invoice.sweepHash &&
      invoice.legacyReceivedBaseRaw === undefined &&
      Object.keys(receivedByTx).length === 0 &&
      prevReceived > 0n
    ) {
      invoice.legacyReceivedBaseRaw = prevReceived.toString();
      dirty = true;
    }

    let pendingTotal = 0n;
    for (const r of receivables) {
      pendingTotal += r.amountRaw;
      if (!invoice.txHashes.includes(r.hash)) {
        invoice.txHashes.push(r.hash);
        dirty = true;
      }
      if (!(r.hash in receivedByTx)) {
        receivedByTx[r.hash] = r.amountRaw.toString();
        dirty = true;
      }
    }

    let trackedTotal =
      invoice.legacyReceivedBaseRaw && UINT_RE.test(invoice.legacyReceivedBaseRaw)
        ? BigInt(invoice.legacyReceivedBaseRaw)
        : 0n;
    for (const amtStr of Object.values(receivedByTx)) {
      if (UINT_RE.test(amtStr)) trackedTotal += BigInt(amtStr);
    }

    // Compute cumulative received idempotently across RPC failures & retries.
    let observedRaw: bigint;
    if (invoice.sweepHash && state.balanceRaw === 0n) {
      observedRaw = trackedTotal;
    } else if (sameNodeSnapshot) {
      const snapshotObserved = state.balanceRaw + pendingTotal;
      observedRaw = snapshotObserved > trackedTotal ? snapshotObserved : trackedTotal;
    } else {
      // Failover caused account_info and receivable to come from different nodes;
      // do not sum them together to avoid double-counting a recently pocketed block.
      observedRaw = state.balanceRaw > trackedTotal ? state.balanceRaw : trackedTotal;
    }
    const totalReceived = observedRaw > prevReceived ? observedRaw : prevReceived;

    if (totalReceived !== prevReceived) {
      invoice.receivedRaw = totalReceived.toString();
      invoice.receivedXno = rawToXno(totalReceived);
      const required = BigInt(invoice.amountRaw);
      invoice.overpaidRaw =
        totalReceived > required ? (totalReceived - required).toString() : "0";
      dirty = true;
    }

    const required = BigInt(invoice.amountRaw);
    const now = this.nowSeconds();

    if (totalReceived >= required) {
      if (invoice.status === "expired") {
        if (!invoice.latePayment) {
          invoice.latePayment = true;
          invoice.paidAt = invoice.paidAt ?? now;
          this.store.save();
          this.webhooks.emit("invoice.late_payment", invoice);
          dirty = false;
        }
      } else if (invoice.status === "pending" || invoice.status === "partial") {
        invoice.status = "paid";
        invoice.paidAt = now;
        this.store.save();
        this.webhooks.emit("invoice.paid", invoice);
        dirty = false;
      }
    } else if (totalReceived > 0n) {
      if (now >= invoice.expiresAt && invoice.status !== "expired") {
        invoice.status = "expired";
        this.store.save();
        this.webhooks.emit("invoice.expired", invoice);
        this.untrackAddress(invoice.depositAddress);
        dirty = false;
      } else if (invoice.status === "pending") {
        invoice.status = "partial";
        this.store.save();
        this.webhooks.emit("invoice.partial", invoice);
        dirty = false;
      }
    } else if (now >= invoice.expiresAt && invoice.status === "pending") {
      invoice.status = "expired";
      this.store.save();
      this.webhooks.emit("invoice.expired", invoice);
      this.untrackAddress(invoice.depositAddress);
      dirty = false;
    }

    if (dirty) {
      this.store.save();
    }

    // Pocket confirmed receivables & sweep to cold storage if configured.
    if (receivables.length > 0 || (this.sweepTo && state.balanceRaw > 0n)) {
      await this.pocketAndSweepLocked(invoice, receivables, state);
    } else if (!this.sweepTo && invoice.status === "paid") {
      // Stop polling forever once paid and fully pocketed when cold sweep is disabled.
      this.settledWithoutSweep.add(invoice.id);
      this.untrackAddress(invoice.depositAddress);
    }

    return invoice;
  }

  public sweepInvoice(invoiceId: string): Promise<InvoiceRecord | undefined> {
    if (!this.sweepTo) {
      return Promise.reject(new Error("Cold sweep is not configured (--sweep-to)"));
    }
    return this.withInvoiceLock(invoiceId, async () => {
      if (this.closed) return this.store.get(invoiceId);
      return this.recheckInvoiceLocked(invoiceId);
    });
  }

  private async pocketAndSweepLocked(
    invoice: InvoiceRecord,
    receivables: Array<{ hash: string; amountRaw: bigint }>,
    initialState: {
      opened: boolean;
      frontier: string;
      balanceRaw: bigint;
      representative: string;
    }
  ): Promise<void> {
    let state = initialState;
    const derived = this.wallet.deriveDepositAddress(invoice.accountIndex);

    for (const rec of receivables) {
      if (this.closed) return;
      const workRoot = state.opened ? state.frontier : derived.publicKey;
      const work = await this.getWork(workRoot);
      const signed = this.wallet.signReceive(invoice.accountIndex, {
        walletBalanceRaw: state.balanceRaw.toString(),
        representativeAddress: state.representative,
        frontier: state.frontier,
        transactionHash: rec.hash,
        amountRaw: rec.amountRaw.toString(),
        work,
      });
      const { data: proc } = await this.postRpc(this.rpcUrls, {
        action: "process",
        json_block: "true",
        subtype: "receive",
        block: signed,
      });
      if (typeof proc.hash !== "string" || !HEX_64_RE.test(proc.hash)) {
        throw new Error(
          typeof proc.error === "string"
            ? `Failed to pocket receivable ${rec.hash}: ${proc.error}`
            : `Failed to pocket receivable ${rec.hash}`
        );
      }
      const receiveHash = proc.hash.toUpperCase();
      if (!invoice.receiveHashes.includes(receiveHash)) {
        invoice.receiveHashes.push(receiveHash);
      }
      state = {
        opened: true,
        frontier: receiveHash,
        balanceRaw: state.balanceRaw + rec.amountRaw,
        representative: state.representative,
      };
      this.store.save();
    }

    if (!this.sweepTo && invoice.status === "paid") {
      this.settledWithoutSweep.add(invoice.id);
      this.untrackAddress(invoice.depositAddress);
    }

    if (this.sweepTo && !this.closed && state.opened && state.balanceRaw > 0n) {
      // Only sweep full balance once invoice is paid/late-paid/swept/expired with funds.
      const shouldSweep =
        invoice.status === "paid" ||
        invoice.status === "swept" ||
        invoice.latePayment ||
        invoice.status === "expired";
      if (!shouldSweep) return;

      const work = await this.getWork(state.frontier);
      const signedSweep = this.wallet.signSend(invoice.accountIndex, {
        walletBalanceRaw: state.balanceRaw.toString(),
        toAddress: this.sweepTo,
        representativeAddress: state.representative,
        frontier: state.frontier,
        amountRaw: state.balanceRaw.toString(),
        work,
      });
      const { data: proc } = await this.postRpc(this.rpcUrls, {
        action: "process",
        json_block: "true",
        subtype: "send",
        block: signedSweep,
      });
      if (typeof proc.hash !== "string" || !HEX_64_RE.test(proc.hash)) {
        throw new Error(
          typeof proc.error === "string"
            ? `Failed to sweep ${invoice.id}: ${proc.error}`
            : `Failed to sweep ${invoice.id}`
        );
      }
      const sweepHash = proc.hash.toUpperCase();
      invoice.sweepHash = sweepHash;
      const sweepHashes = (invoice.sweepHashes ??= []);
      if (!sweepHashes.includes(sweepHash)) {
        sweepHashes.push(sweepHash);
      }
      invoice.sweptAt = this.nowSeconds();
      if (invoice.status === "paid") {
        invoice.status = "swept";
      }
      this.store.save();
      this.untrackAddress(invoice.depositAddress);
      this.webhooks.emit("invoice.swept", invoice);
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
    if (this.invoiceLocks.size > 0) {
      await Promise.allSettled(Array.from(this.invoiceLocks.values()));
    }
  }
}
