import http from "node:http";
import { describe, expect, it } from "vitest";
import { HdMerchantWallet } from "../src/hd-wallet";
import { InvoiceStore } from "../src/store";
import { xnoToRaw } from "../src/types";
import {
  WebhookDispatcher,
  assertWebhookUrlSyntax,
  isBlockedWebhookIp,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../src/webhooks";

const SECRET = "whsec_test_0123456789abcdef";

describe("Signed Webhooks & SSRF Protection", () => {
  it("signs and verifies HMAC-SHA256 webhooks and rejects tampering/expiry", () => {
    const body = JSON.stringify({ event: "invoice.paid", id: "inv_1" });
    const now = 1_750_000_000;
    const header = signWebhookPayload(body, SECRET, now);

    expect(verifyWebhookSignature(body, header, SECRET, { nowSeconds: () => now + 10 })).toBe(true);
    expect(verifyWebhookSignature(body + " ", header, SECRET, { nowSeconds: () => now })).toBe(false);
    expect(verifyWebhookSignature(body, header, "wrong_secret", { nowSeconds: () => now })).toBe(false);
    expect(
      verifyWebhookSignature(body, header, SECRET, { toleranceSeconds: 300, nowSeconds: () => now + 301 })
    ).toBe(false);

    // Multi-v1 secret rotation support
    const oldSig = signWebhookPayload(body, "old_secret", now).split(",")[1];
    const newSig = signWebhookPayload(body, SECRET, now).split(",")[1];
    expect(
      verifyWebhookSignature(body, `t=${now},${oldSig},${newSig}`, SECRET, {
        nowSeconds: () => now,
      })
    ).toBe(true);
  });

  it("blocks SSRF private/metadata/scheme webhook URLs even with allowLocalhost", () => {
    expect(() => assertWebhookUrlSyntax("file:///etc/passwd", true)).toThrow(/scheme/i);
    expect(() => assertWebhookUrlSyntax("https://user:pass@example.com/hook", true)).toThrow(/credentials/i);
    expect(() => assertWebhookUrlSyntax("http://127.0.0.1:8080/hook", false)).toThrow(/SSRF/i);
    expect(() => assertWebhookUrlSyntax("http://169.254.169.254/latest", true)).toThrow(/SSRF/i);
    expect(() => assertWebhookUrlSyntax("http://metadata.google.internal./hook", true)).toThrow(/SSRF/i);
    expect(() => assertWebhookUrlSyntax("http://[::169.254.169.254]/hook", true)).toThrow(/SSRF/i);
    expect(() => assertWebhookUrlSyntax("http://[::ffff:0:127.0.0.1]/hook", true)).toThrow(/SSRF/i);
    expect(() => assertWebhookUrlSyntax("http://[::ffff:0:169.254.169.254]/hook", true)).toThrow(/SSRF/i);
    expect(() => assertWebhookUrlSyntax("http://[::0.0.0.1]/hook", false)).toThrow(/SSRF/i);
    expect(isBlockedWebhookIp("::0.0.0.1", true)).toBe(true);
    expect(() => assertWebhookUrlSyntax("http://10.0.0.5/hook", true)).toThrow(/SSRF/i);
    expect(assertWebhookUrlSyntax("http://127.0.0.1:8080/hook", true).hostname).toBe("127.0.0.1");
  });

  it("retries transient 500 webhook failures and succeeds on retry", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      calls++;
      if (calls === 1) return new Response("err", { status: 500 });
      const sig = new Headers(init?.headers).get("X-Nano-Signature")!;
      const body = String(init?.body ?? "");
      expect(verifyWebhookSignature(body, sig, SECRET)).toBe(true);
      return new Response("ok", { status: 200 });
    };

    const wallet = new HdMerchantWallet("1".repeat(64));
    const store = new InvoiceStore({ seedFingerprint: wallet.seedFingerprint });
    const inv = store.allocateIndexAndCreateInvoice({
      deriveAddress: (i) => wallet.deriveDepositAddress(i).address,
      amountRaw: xnoToRaw("0.01"),
      ttlSeconds: 900,
      nowSeconds: Math.floor(Date.now() / 1000),
    });

    const dispatcher = new WebhookDispatcher({
      webhookUrl: "http://127.0.0.1:9999/webhook",
      webhookSecret: SECRET,
      allowLocalhost: true,
      retryDelaysMs: [0, 20, 40],
      store,
      fetchImpl: mockFetch,
    });

    dispatcher.emit("invoice.paid", inv);
    await new Promise((r) => setTimeout(r, 120));
    await dispatcher.close();

    expect(calls).toBe(2);
    const deliveries = store.listDeliveries();
    expect(deliveries[0].status).toBe("delivered");
    expect(deliveries[0].attempts).toBe(2);
  });

  it("handles mid-body TCP reset on pinned HTTP webhook without crashing or hanging", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Length": "100" });
      res.write("partial");
      setTimeout(() => res.socket?.destroy(), 15);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const wallet = new HdMerchantWallet("2".repeat(64));
    const store = new InvoiceStore({ seedFingerprint: wallet.seedFingerprint });
    const inv = store.allocateIndexAndCreateInvoice({
      deriveAddress: (i) => wallet.deriveDepositAddress(i).address,
      amountRaw: xnoToRaw("0.01"),
      ttlSeconds: 900,
      nowSeconds: Math.floor(Date.now() / 1000),
    });

    const dispatcher = new WebhookDispatcher({
      webhookUrl: `http://127.0.0.1:${port}/reset`,
      webhookSecret: SECRET,
      allowLocalhost: true,
      retryDelaysMs: [0],
      store,
      timeoutMs: 2000,
    });

    try {
      dispatcher.emit("invoice.paid", inv);
      await new Promise((r) => setTimeout(r, 150));
      await dispatcher.close();
      const deliveries = store.listDeliveries();
      expect(deliveries[0].status).toBe("failed");
      expect(deliveries[0].lastError).toBeTruthy();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
