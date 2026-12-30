import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookupCallback } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import type { InvoiceStore } from "./store";
import type { InvoiceRecord, WebhookDeliveryRecord, WebhookEventType } from "./types";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Delay before each attempt: quick at first, then backing off for about 28 hours in total. */
const DEFAULT_RETRY_DELAYS_MS = [
  0, 1500, 5000, 15_000, MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE,
  HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR, 12 * HOUR,
];
const MAX_IN_FLIGHT = 8;

function formatSafeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}

function parseIpv4(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((p) => p < 0 || p > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isBlockedIpv4(ip: string, allowLocalhost: boolean): boolean {
  const n = parseIpv4(ip);
  if (n === null) return true;
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  const c = (n >>> 8) & 0xff;
  if (a === 127) return !allowLocalhost;
  if (a === 169 && b === 254) return true;
  if (a === 0 || a === 10 || a >= 224) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function parseIpv6ToBigInt(ip: string): bigint | null {
  const noZone = ip.split("%")[0];
  if (!noZone.includes(":")) return null;
  let normalized = noZone.toLowerCase();
  const lastColon = normalized.lastIndexOf(":");
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4(tail);
    if (v4 === null) return null;
    normalized = `${normalized.slice(0, lastColon + 1)}${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  let out = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out = (out << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return out;
}

function isBlockedIpv6(ip: string, allowLocalhost: boolean): boolean {
  const noZone = ip.split("%")[0].toLowerCase();
  const hasDottedTail = noZone.slice(noZone.lastIndexOf(":") + 1).includes(".");
  const n = parseIpv6ToBigInt(ip);
  if (n === null) return true;
  if (n === 0n) return true;
  // Treat ::1 as loopback ONLY when not written as IPv4-compatible ::0.0.0.1
  if (n === 1n) {
    return hasDottedTail ? true : !allowLocalhost;
  }
  // Always block deprecated IPv4-translated prefix ::ffff:0:0:0/96 (e.g. ::ffff:0:127.0.0.1)
  if (n >> 32n === 0xffff0000n) {
    return true;
  }
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96)
  if (n >> 32n === 0xffffn || (n >> 32n === 0n && n > 1n)) {
    const v4 = Number(n & 0xffffffffn);
    return isBlockedIpv4(
      `${(v4 >>> 24) & 0xff}.${(v4 >>> 16) & 0xff}.${(v4 >>> 8) & 0xff}.${v4 & 0xff}`,
      allowLocalhost
    );
  }
  if (n >> 32n === 0x0064ff9b0000000000000000n) return true; // NAT64 64:ff9b::/96
  if (n >> 80n === 0x0064ff9b0001n) return true; // NAT64 64:ff9b:1::/48
  if (n >> 64n === 0x0100000000000000n) return true; // Discard 100::/64
  if (n >> 96n === 0x20010000n) return true; // Teredo 2001::/32
  if (n >> 96n === 0x20010db8n) return true; // Documentation 2001:db8::/32
  if (n >> 112n === 0x2002n) return true; // 6to4 2002::/16
  if (n >> 121n === 0x7en) return true; // ULA fc00::/7
  if (n >> 118n === 0x3fan) return true; // Link-local fe80::/10
  if (n >> 118n === 0x3fbn) return true; // Deprecated site-local fec0::/10
  if (n >> 120n === 0xffn) return true; // Multicast ff00::/8
  return false;
}

export function isBlockedWebhookIp(ip: string, allowLocalhost: boolean): boolean {
  const clean = ip.toLowerCase().replace(/^\[|\]$/g, "");
  return clean.includes(":")
    ? isBlockedIpv6(clean, allowLocalhost)
    : isBlockedIpv4(clean, allowLocalhost);
}

export function assertWebhookUrlSyntax(rawUrl: string, allowLocalhost: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid webhook URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Disallowed webhook URL scheme "${parsed.protocol}"`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Webhook URL must not contain embedded credentials");
  }
  const h = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!h || h === "metadata.google.internal" || h.endsWith(".internal") || h.endsWith(".local")) {
    throw new Error(`Blocked webhook host "${parsed.hostname}" (SSRF policy)`);
  }
  if (h === "localhost" || h.endsWith(".localhost")) {
    if (!allowLocalhost) {
      throw new Error(`Blocked loopback webhook host "${parsed.hostname}" (SSRF policy)`);
    }
    return parsed;
  }
  if (parseIpv4(h) !== null || h.includes(":")) {
    if (isBlockedWebhookIp(h, allowLocalhost)) {
      throw new Error(`Blocked webhook IP "${parsed.hostname}" (SSRF policy)`);
    }
  }
  return parsed;
}

export async function assertWebhookUrlResolved(
  rawUrl: string,
  allowLocalhost: boolean
): Promise<URL> {
  const parsed = assertWebhookUrlSyntax(rawUrl, allowLocalhost);
  const h = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (parseIpv4(h) !== null || h.includes(":")) return parsed;
  const records = await dnsLookup(h, { all: true, verbatim: true });
  if (records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for webhook host "${h}"`);
  }
  for (const r of records) {
    if (isBlockedWebhookIp(r.address, allowLocalhost)) {
      throw new Error(`Blocked webhook host "${h}" resolving to "${r.address}" (SSRF policy)`);
    }
  }
  return parsed;
}

/**
 * Single-lookup SSRF-safe HTTP/HTTPS POST using Node's native `lookup` hook.
 * Eliminates DNS rebinding (TOCTOU) between validation and socket connect while preserving TLS SNI.
 */
function postWebhookPinned(
  parsed: URL,
  body: string,
  headers: Record<string, string>,
  allowLocalhost: boolean,
  signal: AbortSignal
): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    const literalIp = parseIpv4(hostname) !== null || hostname.includes(":");
    if (literalIp && isBlockedWebhookIp(hostname, allowLocalhost)) {
      reject(new Error(`Blocked webhook IP "${hostname}" (SSRF policy)`));
      return;
    }

    const reqOptions: https.RequestOptions = {
      protocol: parsed.protocol,
      hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: "POST",
      headers: {
        ...headers,
        "Content-Length": Buffer.byteLength(body, "utf8").toString(),
      },
      signal,
      ...(literalIp
        ? {}
        : {
            lookup: (lookupHost, opts, cb) => {
              dnsLookupCallback(lookupHost, { all: true, verbatim: true }, (err, records) => {
                if (err) {
                  cb(err, "", 4);
                  return;
                }
                if (!records || records.length === 0) {
                  cb(new Error(`DNS lookup returned no addresses for webhook host "${lookupHost}"`), "", 4);
                  return;
                }
                for (const rec of records) {
                  if (isBlockedWebhookIp(rec.address, allowLocalhost)) {
                    cb(
                      new Error(
                        `Blocked webhook host "${lookupHost}" resolving to "${rec.address}" (SSRF policy)`
                      ),
                      "",
                      4
                    );
                    return;
                  }
                }
                const filtered =
                  opts && opts.family && opts.family !== 0
                    ? records.filter((rec) => rec.family === opts.family)
                    : records;
                if (filtered.length === 0) {
                  cb(
                    new Error(`DNS lookup returned no matching addresses for webhook host "${lookupHost}"`),
                    "",
                    4
                  );
                  return;
                }
                if (opts && opts.all) {
                  (cb as (err: NodeJS.ErrnoException | null, addresses: typeof filtered) => void)(
                    null,
                    filtered
                  );
                } else {
                  cb(null, filtered[0].address, filtered[0].family);
                }
              });
            },
          }),
    };

    let settled = false;
    const finish = (err: Error | null, status?: number) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve({ status: status ?? 0 });
    };

    const req = mod.request(reqOptions, (res) => {
      res.on("error", (err) => finish(err instanceof Error ? err : new Error("Webhook response error")));
      res.on("close", () => {
        if (!res.readableEnded) {
          finish(new Error("Webhook response closed prematurely"));
        }
      });
      res.on("end", () => {
        finish(null, res.statusCode ?? 0);
      });
      res.resume();
    });
    req.on("error", (err) => finish(err instanceof Error ? err : new Error("Webhook request error")));
    req.write(body, "utf8");
    req.end();
  });
}

/**
 * Stripe-style HMAC-SHA256 webhook signature:
 *   X-Nano-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256(t + "." + rawBody)>
 */
export function signWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSec: number
): string {
  const mac = createHmac("sha256", secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest("hex");
  return `t=${timestampSec},v1=${mac}`;
}

export function verifyWebhookSignature(
  rawBody: string,
  header: string,
  secret: string,
  options: { toleranceSeconds?: number; nowSeconds?: () => number } = {}
): boolean {
  if (!header || !secret) return false;
  const tolerance = options.toleranceSeconds ?? 300;
  const now = options.nowSeconds ? options.nowSeconds() : Math.floor(Date.now() / 1000);

  let tsStr: string | undefined;
  const sigHexes: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "t" && tsStr === undefined) tsStr = v;
    else if (k === "v1" && /^[0-9a-fA-F]{64}$/.test(v)) sigHexes.push(v);
  }

  if (!tsStr || sigHexes.length === 0 || !/^\d+$/.test(tsStr)) {
    return false;
  }
  const ts = Number(tsStr);
  if (!Number.isSafeInteger(ts) || Math.abs(now - ts) > tolerance) {
    return false;
  }

  const expectedHex = createHmac("sha256", secret)
    .update(`${ts}.${rawBody}`)
    .digest("hex");
  const expected = Buffer.from(expectedHex, "hex");
  for (const sigHex of sigHexes) {
    const actual = Buffer.from(sigHex.toLowerCase(), "hex");
    if (expected.length === actual.length && timingSafeEqual(expected, actual)) {
      return true;
    }
  }
  return false;
}

export interface WebhookDispatcherOptions {
  webhookUrl?: string;
  webhookSecret?: string;
  allowLocalhost?: boolean;
  retryDelaysMs?: number[];
  store: InvoiceStore;
  fetchImpl?: typeof fetch;
  nowSeconds?: () => number;
  timeoutMs?: number;
}

export class WebhookDispatcher {
  private readonly url?: string;
  private readonly safeDisplayUrl?: string;
  private readonly secret?: string;
  private readonly allowLocalhost: boolean;
  private readonly retryDelaysMs: number[];
  private readonly store: InvoiceStore;
  private readonly fetchImpl?: typeof fetch;
  private readonly nowSeconds: () => number;
  private readonly timeoutMs: number;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly busy = new Set<string>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly inFlight = new Set<Promise<void>>();
  private closed = false;

  constructor(options: WebhookDispatcherOptions) {
    this.allowLocalhost = options.allowLocalhost === true;
    if (options.webhookUrl) {
      if (!options.webhookSecret || options.webhookSecret.trim().length === 0) {
        throw new Error("webhookSecret is required when webhookUrl is configured");
      }
      this.url = assertWebhookUrlSyntax(options.webhookUrl, this.allowLocalhost).toString();
      this.safeDisplayUrl = formatSafeUrl(this.url);
      this.secret = options.webhookSecret;
    }
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.store = options.store;
    this.fetchImpl = options.fetchImpl;
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.timeoutMs = options.timeoutMs ?? 8000;
  }

  private buildBody(
    id: string,
    event: WebhookEventType,
    createdAt: number,
    sequence: number,
    invoice: InvoiceRecord
  ): string {
    const {
      pendingBlock: _pendingBlock,
      needsSettlement: _needsSettlement,
      eventSequence: _eventSequence,
      ...data
    } = invoice;
    return JSON.stringify({ id, event, createdAt, sequence, data });
  }

  /**
   * Adds an event to the outbox in memory. The caller must save the store in the same commit
   * as the invoice change and then call `kick()`.
   */
  public enqueue(event: WebhookEventType, invoice: InvoiceRecord): void {
    if (!this.url || !this.safeDisplayUrl) return;
    const id = `wh_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const createdAt = this.nowSeconds();
    const sequence = (invoice.eventSequence ?? 0) + 1;
    invoice.eventSequence = sequence;
    this.store.queueDelivery({
      id,
      invoiceId: invoice.id,
      event,
      url: this.safeDisplayUrl,
      attempts: 0,
      status: "pending",
      createdAt,
      body: this.buildBody(id, event, createdAt, sequence, invoice),
      nextAttemptAt: Date.now() + (this.retryDelaysMs[0] ?? 0),
    });
  }

  /** Queues, saves and sends one event. */
  public emit(event: WebhookEventType, invoice: InvoiceRecord): void {
    if (!this.url || this.closed) return;
    this.store.commit(invoice, () => this.enqueue(event, invoice));
    this.kick();
  }

  /** Sends a stored delivery again now: same delivery ID, same body, new signature time. */
  public resend(deliveryId: string): WebhookDeliveryRecord | undefined {
    if (!this.url) throw new Error("Webhooks are not configured");
    const delivery = this.store.getDelivery(deliveryId);
    if (!delivery) return undefined;
    if (!this.busy.has(deliveryId)) {
      delivery.status = "pending";
      delivery.attempts = 0;
      delivery.nextAttemptAt = Date.now();
      this.store.save();
      const timer = this.timers.get(deliveryId);
      if (timer) clearTimeout(timer);
      this.timers.delete(deliveryId);
      this.kick();
    }
    const { body: _body, ...rest } = delivery;
    return rest;
  }

  /** Schedules every pending delivery in the outbox. Also resumes the outbox after a restart. */
  public kick(): void {
    if (!this.url || this.closed) return;
    const waitingFirstAttempt = new Set<string>();
    for (const d of this.store.pendingDeliveries()) {
      // The first attempts for one invoice go out in order; a later retry does not hold up
      // newer events, so receivers should compare `sequence`.
      const blocked = waitingFirstAttempt.has(d.invoiceId);
      if (d.attempts === 0) waitingFirstAttempt.add(d.invoiceId);
      if (blocked || this.timers.has(d.id) || this.busy.has(d.id)) continue;
      const step = this.retryDelaysMs[Math.min(d.attempts, this.retryDelaysMs.length - 1)] ?? 0;
      const wait = Math.min(step, Math.max(0, (d.nextAttemptAt ?? 0) - Date.now()));
      const timer = setTimeout(() => {
        this.timers.delete(d.id);
        // A finished attempt calls kick() again, so a skipped delivery is picked up then.
        if (this.closed || this.busy.size >= MAX_IN_FLIGHT) return;
        this.busy.add(d.id);
        const task = this.attemptSend(d.id).finally(() => {
          this.busy.delete(d.id);
          this.inFlight.delete(task);
          this.kick();
        });
        this.inFlight.add(task);
      }, wait);
      timer.unref?.();
      this.timers.set(d.id, timer);
    }
  }

  private async attemptSend(deliveryId: string): Promise<void> {
    const delivery = this.store.getDelivery(deliveryId);
    if (!delivery || delivery.status !== "pending") return;
    if (this.closed || !this.url || !this.secret || !this.safeDisplayUrl) return;
    if (delivery.body === undefined) {
      // Written by a version that did not store bodies: rebuild it under the same ID.
      const invoice = this.store.get(delivery.invoiceId);
      if (!invoice) {
        delivery.status = "failed";
        delivery.lastError = "Invoice no longer exists";
        this.store.saveSoon();
        return;
      }
      delivery.body = this.buildBody(delivery.id, delivery.event, delivery.createdAt, 0, invoice);
    }
    const rawBody = delivery.body;
    delivery.url = this.safeDisplayUrl;

    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const ts = this.nowSeconds();
      const signature = signWebhookPayload(rawBody, this.secret, ts);
      const headers = {
        "Content-Type": "application/json",
        "X-Nano-Signature": signature,
        "X-Nano-Event": delivery.event,
        "X-Nano-Delivery-Id": delivery.id,
      };

      let status: number;
      if (this.fetchImpl) {
        const targetUrl = await assertWebhookUrlResolved(this.url, this.allowLocalhost);
        const res = await this.fetchImpl(targetUrl.toString(), {
          method: "POST",
          headers,
          body: rawBody,
          redirect: "manual",
          signal: controller.signal,
        });
        status = res.status;
        await res.body?.cancel().catch(() => {});
      } else {
        const parsed = assertWebhookUrlSyntax(this.url, this.allowLocalhost);
        const res = await postWebhookPinned(
          parsed,
          rawBody,
          headers,
          this.allowLocalhost,
          controller.signal
        );
        status = res.status;
      }

      if (this.closed) return;
      delivery.attempts += 1;
      delivery.lastHttpStatus = status;

      if (status >= 200 && status < 300) {
        delivery.status = "delivered";
        delivery.deliveredAt = this.nowSeconds();
        delivery.lastError = undefined;
        delivery.nextAttemptAt = undefined;
        this.store.saveSoon();
        return;
      }

      delivery.lastError =
        status >= 300 && status < 400 ? `Webhook redirect (${status}) blocked` : `HTTP ${status}`;
    } catch (err) {
      if (this.closed) return;
      delivery.attempts += 1;
      delivery.lastError = err instanceof Error ? err.message : "Webhook delivery error";
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(controller);
    }

    if (delivery.attempts < this.retryDelaysMs.length) {
      delivery.nextAttemptAt = Date.now() + this.retryDelaysMs[delivery.attempts];
    } else {
      delivery.status = "failed";
      delivery.nextAttemptAt = undefined;
    }
    this.store.saveSoon();
  }

  public async close(): Promise<void> {
    this.closed = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const c of this.activeControllers) c.abort();
    this.activeControllers.clear();
    if (this.inFlight.size > 0) {
      await Promise.allSettled(Array.from(this.inFlight));
    }
    this.store.flush();
  }
}
