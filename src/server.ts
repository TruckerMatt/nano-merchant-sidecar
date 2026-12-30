import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderSVG } from "uqr";
import { HdMerchantWallet } from "./hd-wallet";
import { lockStateFile } from "./lock";
import { AddressCheckError, InvoiceSettler } from "./settler";
import { InvoiceStore } from "./store";
import {
  isValidNanoAddress,
  normalizeNanoAddress,
  rawToXno,
  xnoToRaw,
  type InvoiceRecord,
  type InvoiceStatus,
  type MerchantSidecarOptions,
} from "./types";
import { WebhookDispatcher } from "./webhooks";

const MAX_BODY_BYTES = 64 * 1024;
const VALID_STATUSES = new Set<InvoiceStatus>([
  "pending",
  "partial",
  "paid",
  "swept",
  "expired",
]);

const CHECKOUT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'self'";

export interface MerchantSidecarInstance {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly store: InvoiceStore;
  readonly settler: InvoiceSettler;
  readonly wallet: HdMerchantWallet;
  /** Asynchronous because the deposit address is first checked to be unused on the network. */
  createInvoice(input: {
    amountXno: string;
    ttlSeconds?: number;
    orderId?: string;
    metadata?: Record<string, string>;
  }): Promise<InvoiceRecord>;
  close(): Promise<void>;
}

/** The caller sent an invoice that can never be created. */
class InvoiceInputError extends Error {}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sha256(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

function bearerMatchesKey(authHeader: string | undefined, expectedKeyHash: Buffer): boolean {
  if (!authHeader) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const candidate = match[1].trim();
  if (!candidate) return false;
  return timingSafeEqual(sha256(candidate), expectedKeyHash);
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_BODY_BYTES
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> {
  return new Promise((resolve) => {
    const contentLen = Number(req.headers["content-length"] ?? "0");
    if (Number.isFinite(contentLen) && contentLen > maxBytes) {
      resolve({ ok: false, status: 413, error: "Payload too large" });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        resolve({ ok: false, status: 413, error: "Payload too large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) {
        resolve({ ok: true, data: {} });
        return;
      }
      try {
        resolve({ ok: true, data: JSON.parse(text) });
      } catch {
        resolve({ ok: false, status: 400, error: "Invalid JSON body" });
      }
    });
    req.on("error", () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: 400, error: "Request stream error" });
    });
  });
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  setSecurityHeaders(res);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function resolveCheckoutAsset(filename: string): string | null {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(__dirname, "checkout", filename),
    join(__dirname, "..", "dist", "checkout", filename),
    join(__dirname, "..", "src", "checkout", filename),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function toPublicInvoice(inv: InvoiceRecord) {
  const required = BigInt(inv.amountRaw);
  const received = BigInt(inv.receivedRaw);
  const remaining = required > received ? required - received : 0n;
  const nanoUri = `nano:${encodeURIComponent(inv.depositAddress)}?amount=${encodeURIComponent(remaining.toString())}`;
  return {
    id: inv.id,
    ...(inv.orderId ? { orderId: inv.orderId } : {}),
    status: inv.status,
    latePayment: inv.latePayment,
    depositAddress: inv.depositAddress,
    amountRaw: inv.amountRaw,
    amountXno: inv.amountXno,
    receivedRaw: inv.receivedRaw,
    receivedXno: inv.receivedXno,
    remainingRaw: remaining.toString(),
    remainingXno: rawToXno(remaining),
    nanoUri,
    createdAt: inv.createdAt,
    expiresAt: inv.expiresAt,
  };
}

export async function createMerchantSidecar(
  options: MerchantSidecarOptions
): Promise<MerchantSidecarInstance> {
  if (!options.stateFile && options.ephemeral !== true) {
    throw new Error(
      "stateFile is required: without it a restart reuses deposit addresses and forgets payments. Pass ephemeral: true (--ephemeral) only for tests and demos."
    );
  }
  let instance: MerchantSidecarInstance | undefined;
  let closing: Promise<void> | undefined;
  const lock = options.stateFile
    ? lockStateFile(options.stateFile, () => {
        console.error(
          "[nano-merchant-sidecar] Another process took over the state file; this sidecar stops."
        );
        void close().finally(() => options.onStateFileLost?.());
      })
    : undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      try {
        await instance?.close();
      } finally {
        lock?.release();
      }
    })();
    return closing;
  };
  try {
    instance = await startSidecar(options, lock && (() => lock.assertHeld()));
    return { ...instance, close };
  } catch (err) {
    lock?.release();
    throw err;
  }
}

async function startSidecar(
  options: MerchantSidecarOptions,
  beforeWrite?: () => void
): Promise<MerchantSidecarInstance> {
  if (!options.apiKey || options.apiKey.trim().length < 16) {
    throw new Error("apiKey must be at least 16 characters");
  }
  const expectedKeyHash = sha256(options.apiKey.trim());

  if (options.sweepTo && !isValidNanoAddress(options.sweepTo)) {
    throw new Error(`Invalid sweepTo address: ${options.sweepTo}`);
  }

  const getNow = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4030;
  const boundToLoopback = isLoopbackHostname(host);
  const urlHost = formatHostForUrl(host);

  let configuredPublicUrl: string | undefined;
  if (options.publicUrl !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(options.publicUrl);
    } catch {
      throw new Error("Invalid publicUrl");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("publicUrl must use http:// or https://");
    }
    if (parsed.username || parsed.password) {
      throw new Error("publicUrl must not contain credentials");
    }
    configuredPublicUrl = parsed.toString().replace(/\/+$/, "");
  }

  const wallet = new HdMerchantWallet(options.seed);
  const store = new InvoiceStore({
    stateFile: options.stateFile,
    seedFingerprint: wallet.seedFingerprint,
    beforeWrite,
  });
  const webhooks = new WebhookDispatcher({
    webhookUrl: options.webhookUrl,
    webhookSecret: options.webhookSecret,
    allowLocalhost: options.allowLocalhostWebhooks,
    retryDelaysMs: options.webhookRetryDelaysMs,
    store,
    fetchImpl: options.fetchImpl,
    nowSeconds: getNow,
  });
  const settler = new InvoiceSettler({
    wallet,
    store,
    webhooks,
    rpcUrl: options.rpcUrl,
    workUrl: options.workUrl,
    wsUrl: options.wsUrl,
    sweepTo: options.sweepTo ? normalizeNanoAddress(options.sweepTo) : undefined,
    pollIntervalMs: options.pollIntervalMs,
    devPow: options.devPow,
    fetchImpl: options.fetchImpl,
    nowSeconds: getNow,
    rpcQuorum: options.rpcQuorum,
    archiveAfterDays: options.archiveAfterDays,
    confirmPollMs: options.confirmPollMs,
    epochSigners: options.epochSigners,
  });

  let baseUrl = `http://${urlHost}:${port}`;

  // One allocation at a time, so two requests can never check and take the same index.
  let allocation: Promise<unknown> = Promise.resolve();

  const createInvoice = async (input: {
    amountXno: string;
    ttlSeconds?: number;
    orderId?: string;
    metadata?: Record<string, string>;
  }): Promise<InvoiceRecord> => {
    let amountRaw: bigint;
    try {
      amountRaw = xnoToRaw(input.amountXno);
    } catch (err) {
      throw new InvoiceInputError(errorMessage(err));
    }
    if (amountRaw <= 0n) {
      throw new InvoiceInputError("amountXno must be greater than zero");
    }
    const ttl =
      input.ttlSeconds === undefined ? 900 : Math.floor(input.ttlSeconds);
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > 86_400) {
      throw new InvoiceInputError("ttlSeconds must be an integer between 60 and 86400");
    }
    const created = allocation.then(async () => {
      const minAccountIndex = await settler.findUnusedAccountIndex();
      return store.allocateIndexAndCreateInvoice({
        deriveAddress: (idx) => wallet.deriveDepositAddress(idx).address,
        minAccountIndex,
        amountRaw,
        ttlSeconds: ttl,
        nowSeconds: getNow(),
        orderId: input.orderId,
        metadata: input.metadata,
        onCreate: (inv) => webhooks.enqueue("invoice.created", inv),
      });
    });
    allocation = created.catch(() => {});
    const inv = await created;
    settler.trackInvoice(inv);
    webhooks.kick();
    return inv;
  };

  const handleHttp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    setSecurityHeaders(res);
    if (boundToLoopback) {
      if (typeof req.headers.host !== "string" || !req.headers.host.trim()) {
        sendJson(res, 403, { error: "Missing Host header" });
        return;
      }
      try {
        const reqHostName = new URL(`http://${req.headers.host}`).hostname;
        if (!isLoopbackHostname(reqHostName)) {
          sendJson(res, 403, { error: "Invalid Host header (DNS rebinding protection)" });
          return;
        }
      } catch {
        sendJson(res, 403, { error: "Invalid Host header" });
        return;
      }
    }

    if (options.corsOrigin) {
      res.setHeader("Access-Control-Allow-Origin", options.corsOrigin);
      if (options.corsOrigin !== "*") res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    }

    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
      sendJson(res, 400, { error: "Invalid request URL" });
      return;
    }
    let url: URL;
    try {
      url = new URL(rawUrl, `http://${urlHost}:${port}`);
    } catch {
      sendJson(res, 400, { error: "Invalid request URL" });
      return;
    }

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        service: "nano-merchant-sidecar",
        activeInvoices: store.getActiveInvoices().length,
        sweepEnabled: Boolean(options.sweepTo),
        webhooksEnabled: Boolean(options.webhookUrl),
      });
      return;
    }

    // Hosted Checkout Assets
    if (method === "GET" && url.pathname === "/checkout-assets/app.js") {
      const p = resolveCheckoutAsset("app.js");
      if (!p) {
        sendJson(res, 404, { error: "Checkout asset not built" });
        return;
      }
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-cache" });
      res.end(readFileSync(p));
      return;
    }

    if (method === "GET" && url.pathname === "/checkout-assets/styles.css") {
      const p = resolveCheckoutAsset("styles.css");
      if (!p) {
        sendJson(res, 404, { error: "Checkout asset not built" });
        return;
      }
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-cache" });
      res.end(readFileSync(p));
      return;
    }

    if (method === "GET" && /^\/checkout\/inv_[0-9a-f]{20}$/.test(url.pathname)) {
      const p = resolveCheckoutAsset("index.html");
      if (!p) {
        sendJson(res, 404, { error: "Checkout HTML not built" });
        return;
      }
      res.setHeader("Content-Security-Policy", CHECKOUT_CSP);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(readFileSync(p));
      return;
    }

    // Public Invoice Endpoints (safe fields only — zero metadata/order secrets beyond orderId)
    const pubMatch = /^\/api\/public\/invoices\/(inv_[0-9a-f]{20})(\/qr)?$/.exec(url.pathname);
    if (method === "GET" && pubMatch) {
      const inv = store.get(pubMatch[1]);
      if (!inv) {
        sendJson(res, 404, { error: "Invoice not found" });
        return;
      }
      if (pubMatch[2] === "/qr") {
        const pub = toPublicInvoice(inv);
        const svg = renderSVG(pub.nanoUri, {
          ecc: "M",
          border: 2,
          pixelSize: 6,
          whiteColor: "#ffffff",
          blackColor: "#0a0e14",
        });
        res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
        res.writeHead(200, {
          "Content-Type": "image/svg+xml; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(svg);
        return;
      }
      sendJson(res, 200, toPublicInvoice(inv));
      return;
    }

    // -----------------------------------------------------------------------
    // Authenticated Admin API
    // -----------------------------------------------------------------------
    if (url.pathname.startsWith("/api/")) {
      const authHeader =
        typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
      if (!bearerMatchesKey(authHeader, expectedKeyHash)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      if (method === "POST" && url.pathname === "/api/invoices") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          if (parsed.status === 413) res.setHeader("Connection", "close");
          sendJson(res, parsed.status, { error: parsed.error });
          return;
        }
        const body =
          parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
            ? (parsed.data as {
                amountXno?: unknown;
                ttlSeconds?: unknown;
                orderId?: unknown;
                metadata?: unknown;
              })
            : null;
        if (!body || typeof body.amountXno !== "string") {
          sendJson(res, 400, { error: "amountXno (decimal string) is required" });
          return;
        }
        let orderId: string | undefined;
        if (body.orderId !== undefined) {
          if (typeof body.orderId !== "string" || body.orderId.length > 128) {
            sendJson(res, 400, { error: "orderId must be a string <= 128 chars" });
            return;
          }
          orderId = body.orderId.trim() || undefined;
        }
        let metadata: Record<string, string> | undefined;
        if (body.metadata !== undefined) {
          if (!body.metadata || typeof body.metadata !== "object" || Array.isArray(body.metadata)) {
            sendJson(res, 400, { error: "metadata must be a flat string object" });
            return;
          }
          const entries = Object.entries(body.metadata as Record<string, unknown>);
          if (entries.length > 16) {
            sendJson(res, 400, { error: "metadata supports at most 16 keys" });
            return;
          }
          metadata = Object.create(null) as Record<string, string>;
          for (const [k, v] of entries) {
            if (k === "__proto__" || k === "constructor" || k === "prototype") {
              sendJson(res, 400, { error: "Disallowed metadata key" });
              return;
            }
            if (typeof v !== "string" || k.length > 64 || v.length > 256) {
              sendJson(res, 400, { error: "metadata values must be strings (key<=64, val<=256)" });
              return;
            }
            metadata[k] = v;
          }
        }
        if (body.ttlSeconds !== undefined && typeof body.ttlSeconds !== "number") {
          sendJson(res, 400, { error: "ttlSeconds must be a number" });
          return;
        }
        try {
          const inv = await createInvoice({
            amountXno: body.amountXno,
            ttlSeconds: body.ttlSeconds,
            orderId,
            metadata,
          });
          sendJson(res, 201, {
            ...inv,
            checkoutUrl: `${baseUrl}/checkout/${inv.id}`,
          });
        } catch (err) {
          const status =
            err instanceof InvoiceInputError ? 400 : err instanceof AddressCheckError ? 503 : 500;
          sendJson(res, status, {
            error: status === 500 ? "Could not create the invoice" : errorMessage(err),
          });
        }
        return;
      }

      if (method === "GET" && url.pathname === "/api/invoices") {
        const statusParam = url.searchParams.get("status");
        if (statusParam && !VALID_STATUSES.has(statusParam as InvoiceStatus)) {
          sendJson(res, 400, { error: "Invalid status filter" });
          return;
        }
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam && /^\d+$/.test(limitParam) ? Number(limitParam) : 50;
        const invoices = store.list({
          status: (statusParam as InvoiceStatus) || undefined,
          limit,
        });
        sendJson(res, 200, { invoices });
        return;
      }

      const invMatch = /^\/api\/invoices\/(inv_[0-9a-f]{20})(?:\/(recheck|sweep))?$/.exec(url.pathname);
      if (invMatch) {
        const id = invMatch[1];
        const action = invMatch[2];
        if (method === "GET" && !action) {
          const inv = store.get(id);
          if (!inv) {
            sendJson(res, 404, { error: "Invoice not found" });
            return;
          }
          sendJson(res, 200, { ...inv, checkoutUrl: `${baseUrl}/checkout/${inv.id}` });
          return;
        }
        if (method === "POST" && action === "recheck") {
          let inv: InvoiceRecord | undefined;
          try {
            inv = await settler.recheckInvoice(id);
          } catch (err) {
            sendJson(res, 502, { error: errorMessage(err) });
            return;
          }
          if (!inv) {
            sendJson(res, 404, { error: "Invoice not found" });
            return;
          }
          sendJson(res, 200, inv);
          return;
        }
        if (method === "POST" && action === "sweep") {
          if (!options.sweepTo) {
            sendJson(res, 400, { error: "Cold sweep is not configured (--sweep-to)" });
            return;
          }
          let inv: InvoiceRecord | undefined;
          try {
            inv = await settler.sweepInvoice(id);
          } catch (err) {
            sendJson(res, 502, { error: errorMessage(err) });
            return;
          }
          if (!inv) {
            sendJson(res, 404, { error: "Invoice not found" });
            return;
          }
          sendJson(res, 200, inv);
          return;
        }
      }

      if (method === "GET" && url.pathname === "/api/webhooks/deliveries") {
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam && /^\d+$/.test(limitParam) ? Number(limitParam) : 50;
        sendJson(res, 200, { deliveries: store.listDeliveries(limit) });
        return;
      }

      const resendMatch = /^\/api\/webhooks\/deliveries\/(wh_[0-9a-f]{20})\/resend$/.exec(url.pathname);
      if (method === "POST" && resendMatch) {
        if (!options.webhookUrl) {
          sendJson(res, 400, { error: "Webhooks are not configured (--webhook-url)" });
          return;
        }
        const delivery = webhooks.resend(resendMatch[1]);
        if (!delivery) {
          sendJson(res, 404, { error: "Delivery not found" });
          return;
        }
        sendJson(res, 202, { delivery });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  };

  const server = http.createServer((req, res) => {
    void handleHttp(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal server error" });
      }
    });
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
  } catch (err) {
    await settler.close();
    await webhooks.close();
    throw err;
  }

  const actualPort = (server.address() as AddressInfo).port;
  const displayHost =
    host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
  baseUrl =
    configuredPublicUrl ?? `http://${formatHostForUrl(displayHost)}:${actualPort}`;

  settler.start();
  webhooks.kick();

  return {
    host,
    port: actualPort,
    url: baseUrl,
    store,
    settler,
    wallet,
    createInvoice,
    close: async () => {
      await settler.close();
      try {
        await webhooks.close();
      } catch (err) {
        console.error(`[nano-merchant-sidecar] Could not save state on closing: ${errorMessage(err)}`);
      }
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
