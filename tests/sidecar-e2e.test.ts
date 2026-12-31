import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { createMerchantSidecar, type MerchantSidecarInstance } from "../src/server";
import { xnoToRaw } from "../src/types";
import { verifyWebhookSignature } from "../src/webhooks";
import { MockNode } from "./mock-node";

const MERCHANT_SEED = "0000000000000000000000000000000000000000000000000000000000000077";
const COLD_ADDRESS =
  "nano_1b5ggqf3bue5urkm3k6xh9a5iwz6jsqi5d8kd3br5h1gomrmbjofn4a7e11d";
const API_KEY = "sk_test_merchant_sidecar_secret_123456";
const WEBHOOK_SECRET = "whsec_e2e_secret_123456";

let sidecar: MerchantSidecarInstance | null = null;
afterEach(async () => {
  if (sidecar) {
    await sidecar.close();
    sidecar = null;
  }
});

describe("Merchant Sidecar E2E (HD Invoices, Partial, Auto-Receive, Cold Sweep, Late Payment)", () => {
  it("handles full invoice lifecycle with real Ed25519 block verification and signed webhooks", async () => {
    let nowSec = 1_750_000_000;
    const events: Array<{ event: string; invoiceId: string; status: string; latePayment: boolean }> = [];

    // Honest mock node: checks signatures, chain order and amounts.
    const node = new MockNode();
    const nodeFetch = node.fetch();

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      // Capture webhook deliveries & verify HMAC signature!
      if (url.includes("/hook")) {
        const hdrs = new Headers(init?.headers);
        const raw = String(init?.body ?? "");
        const sig = hdrs.get("X-Nano-Signature")!;
        expect(verifyWebhookSignature(raw, sig, WEBHOOK_SECRET, { nowSeconds: () => nowSec })).toBe(true);
        const payload = JSON.parse(raw) as {
          event: string;
          data: { id: string; status: string; latePayment: boolean };
        };
        events.push({
          event: payload.event,
          invoiceId: payload.data.id,
          status: payload.data.status,
          latePayment: payload.data.latePayment,
        });
        return new Response("ok", { status: 200 });
      }

      return nodeFetch(input, init);
    };

    sidecar = await createMerchantSidecar({
      seed: MERCHANT_SEED,
      apiKey: API_KEY,
      sweepTo: COLD_ADDRESS,
      rpcUrl: "https://mock-rpc.local",
      webhookUrl: "http://127.0.0.1:9999/hook",
      webhookSecret: WEBHOOK_SECRET,
      allowLocalhostWebhooks: true,
      webhookRetryDelaysMs: [0],
      pollIntervalMs: 0,
      fetchImpl: mockFetch,
      ephemeral: true,
      devPow: true,
      nowSeconds: () => nowSec,
      port: 0,
    });

    // 1. Admin auth guard
    const unauth = await fetch(`${sidecar.url}/api/invoices`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amountXno: "0.005" }),
    });
    expect(unauth.status).toBe(401);

    // 2. Two invoices for exact same round amount -> 2 DISTINCT deposit addresses!
    const create = async (orderId: string, ttlSeconds = 900) => {
      const r = await fetch(`${sidecar!.url}/api/invoices`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${API_KEY}`,
        },
        body: JSON.stringify({ amountXno: "0.005", orderId, ttlSeconds }),
      });
      expect(r.status).toBe(201);
      return (await r.json()) as { id: string; depositAddress: string; checkoutUrl: string };
    };
    const invA = await create("order_A");
    const invB = await create("order_B", 60);
    expect(invA.depositAddress).not.toBe(invB.depositAddress);

    // 3. Public checkout page & sandboxed QR SVG
    const htmlRes = await fetch(invA.checkoutUrl);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-security-policy")).toContain("script-src 'self'");
    const qrRes = await fetch(`${sidecar.url}/api/public/invoices/${invA.id}/qr`);
    expect(qrRes.status).toBe(200);
    expect(qrRes.headers.get("content-security-policy")).toContain("sandbox");

    // 4. Partial payment (0.002 XNO) on invA -> partial + pocketed, NOT swept yet
    node.pay(invA.depositAddress, xnoToRaw("0.002"));
    await sidecar.settler.recheckInvoice(invA.id);
    const afterPartial = sidecar.store.get(invA.id)!;
    expect(afterPartial.status).toBe("partial");
    expect(afterPartial.receiveHashes.length).toBe(1);
    expect(afterPartial.sweepHash).toBeUndefined();

    // 5. Remaining payment (0.003 XNO) on invA -> paid -> pocketed -> auto-swept to COLD_ADDRESS!
    node.pay(invA.depositAddress, xnoToRaw("0.003"));
    await sidecar.settler.recheckInvoice(invA.id);
    const afterPaid = sidecar.store.get(invA.id)!;
    expect(afterPaid.status).toBe("swept");
    expect(afterPaid.receiveHashes.length).toBe(2);
    expect(afterPaid.sweepHash).toMatch(/^[0-9A-F]{64}$/);
    expect(node.received(COLD_ADDRESS)).toBe(xnoToRaw("0.005"));

    // 6. Expiry & late payment on invB -> still swept to cold storage!
    nowSec += 120;
    node.now = nowSec;
    await sidecar.settler.recheckInvoice(invB.id);
    expect(sidecar.store.get(invB.id)!.status).toBe("expired");

    node.pay(invB.depositAddress, xnoToRaw("0.005"));
    await sidecar.settler.recheckInvoice(invB.id);
    const lateB = sidecar.store.get(invB.id)!;
    expect(lateB.status).toBe("expired");
    expect(lateB.latePayment).toBe(true);
    expect(lateB.sweepHash).toMatch(/^[0-9A-F]{64}$/);

    await new Promise((r) => setTimeout(r, 80));
    const invAEvents = events.filter((e) => e.invoiceId === invA.id).map((e) => e.event);
    expect(invAEvents).toContain("invoice.created");
    expect(invAEvents).toContain("invoice.partial");
    expect(invAEvents).toContain("invoice.paid");
    expect(invAEvents).toContain("invoice.swept");

    const invBEvents = events.filter((e) => e.invoiceId === invB.id).map((e) => e.event);
    expect(invBEvents).toContain("invoice.expired");
    expect(invBEvents).toContain("invoice.late_payment");
    expect(invBEvents).toContain("invoice.swept");
  });

  it("does not double-count post-sweep retries and cleans up invoiceLocks", async () => {
    let failProcess = true;
    const node = new MockNode();
    const mockFetch = node.fetch((body) =>
      body.action === "process" && failProcess
        ? Response.json({ error: "unavailable" }, { status: 503 })
        : undefined
    );

    let nowSec = 1_750_000_000;
    sidecar = await createMerchantSidecar({
      seed: MERCHANT_SEED,
      apiKey: API_KEY,
      sweepTo: COLD_ADDRESS,
      rpcUrl: "https://mock-rpc.local",
      pollIntervalMs: 0,
      fetchImpl: mockFetch,
      ephemeral: true,
      devPow: true,
      nowSeconds: () => nowSec,
      port: 0,
    });

    const inv = await sidecar.createInvoice({ amountXno: "0.010", ttlSeconds: 60 });

    // Partial 0.004 XNO expires and sweeps
    failProcess = false;
    node.pay(inv.depositAddress, xnoToRaw("0.004"));
    nowSec += 120;
    await sidecar.settler.recheckInvoice(inv.id);
    expect(sidecar.store.get(inv.id)!.sweepHashes?.length).toBe(1);
    expect(sidecar.store.get(inv.id)!.receivedRaw).toBe(xnoToRaw("0.004").toString());

    // Late 0.001 XNO arrives, broadcasting fails across 4 retries -> MUST stay 0.005 XNO!
    failProcess = true;
    node.pay(inv.depositAddress, xnoToRaw("0.001"));
    for (let i = 0; i < 4; i++) {
      await expect(sidecar.settler.recheckInvoice(inv.id)).rejects.toThrow();
    }
    expect(sidecar.store.get(inv.id)!.receivedRaw).toBe(xnoToRaw("0.005").toString());
    expect(sidecar.store.get(inv.id)!.latePayment).toBe(false);

    // The node recovers; sweepInvoice processes and appends second sweep hash
    failProcess = false;
    await sidecar.settler.sweepInvoice(inv.id);
    expect(sidecar.store.get(inv.id)!.sweepHashes?.length).toBe(2);

    // Confirm invoiceLocks map did NOT leak
    const locks = (sidecar.settler as unknown as { invoiceLocks: Map<string, unknown> }).invoiceLocks;
    expect(locks.size).toBe(0);

    // Simulate a legacy swept invoice upgrading across TWO subsequent payments
    const legacy = await sidecar.createInvoice({ amountXno: "0.010", ttlSeconds: 60 });
    legacy.status = "expired";
    legacy.receivedRaw = xnoToRaw("0.004").toString();
    legacy.sweepHash = "c".repeat(64).toUpperCase();
    legacy.receivedByTx = {};
    legacy.legacyReceivedBaseRaw = undefined;

    node.pay(legacy.depositAddress, xnoToRaw("0.001"));
    await sidecar.settler.recheckInvoice(legacy.id);
    expect(sidecar.store.get(legacy.id)!.receivedRaw).toBe(xnoToRaw("0.005").toString());
    expect(sidecar.store.get(legacy.id)!.legacyReceivedBaseRaw).toBe(xnoToRaw("0.004").toString());

    node.pay(legacy.depositAddress, xnoToRaw("0.002"));
    await sidecar.settler.recheckInvoice(legacy.id);
    expect(sidecar.store.get(legacy.id)!.receivedRaw).toBe(xnoToRaw("0.007").toString());
  });

  it("hardens Host check, publicUrl, malformed URL, sweep 400, metadata, and WS subscribe", async () => {
    await expect(
      createMerchantSidecar({
        seed: MERCHANT_SEED,
        apiKey: API_KEY,
        rpcUrl: "https://mock-rpc.local",
        publicUrl: "javascript:alert(1)",
        ephemeral: true,
        pollIntervalMs: 0,
        port: 0,
      })
    ).rejects.toThrow(/publicUrl/i);

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const wsPort = (wss.address() as { port: number }).port;
    const receivedWsActions: Array<{ action?: string; options?: { accounts?: string[] } }> = [];
    wss.on("connection", (ws) => {
      ws.on("message", (buf) => {
        receivedWsActions.push(JSON.parse(buf.toString("utf8")));
      });
    });

    try {
      sidecar = await createMerchantSidecar({
        seed: MERCHANT_SEED,
        apiKey: API_KEY,
        rpcUrl: "https://mock-rpc.local",
        wsUrl: `ws://127.0.0.1:${wsPort}`,
        ephemeral: true,
        fetchImpl: new MockNode().fetch(),
        corsOrigin: "*",
        pollIntervalMs: 0,
        port: 0,
      });

      // Wait for WS connection (0 active invoices on startup)
      await new Promise((r) => setTimeout(r, 80));

      // Creating first invoice MUST send action: "subscribe" (not "update")
      const inv = await sidecar.createInvoice({ amountXno: "0.01" });
      await new Promise((r) => setTimeout(r, 80));
      expect(receivedWsActions[0]?.action).toBe("subscribe");
      expect(receivedWsActions[0]?.options?.accounts).toEqual([inv.depositAddress]);

      // Second invoice sends "update"
      await sidecar.createInvoice({ amountXno: "0.02" });
      await new Promise((r) => setTimeout(r, 80));
      expect(receivedWsActions[1]?.action).toBe("update");

      // Host DNS-rebinding protection remains active even with corsOrigin: "*"
      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: sidecar!.port,
            path: "/health",
            headers: { Host: "evil.example.com" },
          },
          (res) => resolve(res.statusCode ?? 0)
        );
        req.on("error", reject);
        req.end();
      });
      expect(badHostStatus).toBe(403);

      // Protocol-relative req.url returns 400
      const badUrlStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: sidecar!.port,
            path: "//evil.com/path",
            headers: { Host: `127.0.0.1:${sidecar!.port}` },
          },
          (res) => resolve(res.statusCode ?? 0)
        );
        req.on("error", reject);
        req.end();
      });
      expect(badUrlStatus).toBe(400);

      // Sweep endpoint returns 400 when --sweep-to is not configured
      const sweepRes = await fetch(`${sidecar.url}/api/invoices/${inv.id}/sweep`, {
        method: "POST",
        headers: { Authorization: `Bearer ${API_KEY}` },
      });
      expect(sweepRes.status).toBe(400);

      // __proto__ metadata key rejected
      const protoRes = await fetch(`${sidecar.url}/api/invoices`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
        body: '{"amountXno":"0.01","metadata":{"__proto__":"bad"}}',
      });
      expect(protoRes.status).toBe(400);
    } finally {
      if (sidecar) {
        await sidecar.close();
        sidecar = null;
      }
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});
