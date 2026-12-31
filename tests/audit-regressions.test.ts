import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, utimesSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { computeStateBlockHash } from "../src/blake2b";
import { tools, wallet } from "../src/nano-web";
import { createMerchantSidecar, type MerchantSidecarInstance } from "../src/server";
import type { MerchantSidecarOptions } from "../src/types";
import { xnoToRaw } from "../src/types";
import { verifyWebhookSignature } from "../src/webhooks";
import { MockNode } from "./mock-node";

const SEED = "77".repeat(32);
const API_KEY = "k".repeat(32);
const SECRET = "whsec_regression_123456";
const COLD = wallet.legacyAccounts("CC".repeat(32), 0, 0)[0].address;
const HOOK = "http://127.0.0.1:9999/hook";
const A = "https://node-a.local";
const B = "https://node-b.local";
const C = "https://node-c.local";

let dir: string;
let open: MerchantSidecarInstance[] = [];
let nowSec: number;
let node: MockNode;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sidecar-audit-"));
  nowSec = 1_750_000_000;
  node = new MockNode();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  for (const s of open) await s.close();
  open = [];
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const stateFile = () => join(dir, "state.json");

async function start(options: Partial<MerchantSidecarOptions> = {}) {
  const s = await createMerchantSidecar({
    seed: SEED,
    apiKey: API_KEY,
    rpcUrl: A,
    devPow: true,
    pollIntervalMs: 0,
    port: 0,
    stateFile: stateFile(),
    fetchImpl: node.fetch(),
    nowSeconds: () => nowSec,
    ...options,
  });
  open.push(s);
  return s;
}
async function stop(s: MerchantSidecarInstance) {
  open = open.filter((x) => x !== s);
  await s.close();
}
const get = (s: MerchantSidecarInstance, id: string) => s.store.get(id)!;
async function until(check: () => boolean) {
  for (let i = 0; i < 300 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

/** fetch that serves webhooks from `hook` and everything else from the node. */
function withHook(
  hook: (payload: any, headers: Headers, raw: string) => number,
  rpc: typeof fetch = node.fetch()
): typeof fetch {
  return async (input, init) => {
    if (!String(input).startsWith(HOOK)) return rpc(input, init);
    const raw = String(init?.body);
    const headers = new Headers(init?.headers);
    expect(
      verifyWebhookSignature(raw, headers.get("X-Nano-Signature")!, SECRET, { nowSeconds: () => nowSec })
    ).toBe(true);
    return new Response("", { status: hook(JSON.parse(raw), headers, raw) });
  };
}
const HOOKS = { webhookUrl: HOOK, webhookSecret: SECRET, allowLocalhostWebhooks: true };

describe("S1: WebSocket-triggered rechecks", () => {
  it("do not raise an unhandled rejection when the RPC fails", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on("unhandledRejection", onRejection);
    let down = false;
    let failed = 0;
    try {
      const s = await start({
        wsUrl: `ws://127.0.0.1:${(wss.address() as { port: number }).port}`,
        fetchImpl: node.fetch(() => {
          if (!down) return undefined;
          failed++;
          return new Response("", { status: 503 });
        }),
      });
      await until(() => wss.clients.size === 1);
      const inv = await s.createInvoice({ amountXno: "1" });
      down = true;
      for (const c of wss.clients) {
        c.send(
          JSON.stringify({
            topic: "confirmation",
            message: { block: { subtype: "send", link_as_account: inv.depositAddress } },
          })
        );
      }
      await until(() => failed > 0);
      await new Promise((r) => setTimeout(r, 30));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});

describe("S2: signing only on verified data", () => {
  const THIEF = wallet.legacyAccounts("EE".repeat(32), 0, 0)[0].address;

  it("does not turn a receive into a send to a thief when the RPC lies about the balance", async () => {
    let lie = false;
    const thiefKey = tools.addressToPublicKey(THIEF).toUpperCase();
    const s = await start({
      fetchImpl: node.fetch((b) => {
        if (!lie) return undefined;
        if (b.action === "account_info") return { ...node.handle(b), balance: "0" };
        if (b.action === "receivable") return { blocks: { [thiefKey]: { amount: "1", source: COLD } } };
        return undefined;
      }),
    });
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    await s.settler.recheckInvoice(inv.id);
    lie = true;
    await s.settler.recheckInvoice(inv.id).catch(() => {});
    expect(node.received(THIEF)).toBe(0n);
    expect(node.processed.length).toBe(1);
  });

  it("refuses block contents that do not match the frontier hash", async () => {
    let lie = false;
    const s = await start({
      sweepTo: COLD,
      fetchImpl: node.fetch((b) => {
        const real = b.action === "block_info" ? node.handle(b) : undefined;
        if (!lie || !real || real.subtype !== "receive") return undefined;
        return { ...real, contents: { ...real.contents, balance: "1" } };
      }),
    });
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("2"));
    await s.settler.recheckInvoice(inv.id);
    lie = true;
    await expect(s.settler.sweepInvoice(inv.id)).rejects.toThrow(/do not match hash/);
    expect(node.processed.length).toBe(1);
  });

  it("derives the amount from verified blocks, not from the receivable reply", async () => {
    const s = await start({
      fetchImpl: node.fetch((b) => {
        if (b.action !== "receivable") return undefined;
        const r = node.handle(b);
        for (const e of Object.values<any>(r.blocks || {})) e.amount = xnoToRaw("100").toString();
        return r;
      }),
    });
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, 1n);
    await s.settler.recheckInvoice(inv.id);
    expect(get(s, inv.id)).toMatchObject({ status: "partial", receivedRaw: "1" });
  });

  it("still pockets a payment whose sender's previous block is a legacy block", async () => {
    const s = await start();
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("5"), { legacyPrevious: true });
    await s.settler.recheckInvoice(inv.id);
    expect(get(s, inv.id).status).toBe("paid");
    expect(node.processed.length).toBe(1);
  });
});

describe("S3: webhook outbox", () => {
  it("delivers after a restart with the same delivery ID and body", async () => {
    const seen: Array<{ id: string; raw: string; status: number }> = [];
    let status = 500;
    const fetchImpl = withHook((p, h, raw) => {
      expect(h.get("X-Nano-Delivery-Id")).toBe(p.id);
      if (p.event === "invoice.paid") seen.push({ id: p.id, raw, status });
      return status;
    });
    let s = await start({ ...HOOKS, fetchImpl, webhookRetryDelaysMs: [0, 60_000] });
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    await s.settler.recheckInvoice(inv.id);
    await until(() => seen.length === 1);
    await stop(s);
    status = 200;
    s = await start({ ...HOOKS, fetchImpl, webhookRetryDelaysMs: [0, 10, 10] });
    await until(() => seen.length === 2);
    expect(seen[1]).toEqual({ ...seen[0], status: 200 });
  });

  it("stores the event in the same write as the status, and rolls both back if it fails", async () => {
    const s = await start({ ...HOOKS, fetchImpl: withHook(() => 500) });
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    const save = vi.spyOn(s.store, "save");
    save.mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await expect(s.settler.recheckInvoice(inv.id)).rejects.toThrow("disk full");
    expect(get(s, inv.id).status).toBe("pending");
    expect(s.store.pendingDeliveries().some((d) => d.event === "invoice.paid")).toBe(false);

    const onDisk: Array<{ status: string; paidQueued: boolean }> = [];
    save.mockRestore();
    const realSave = s.store.save.bind(s.store);
    vi.spyOn(s.store, "save").mockImplementation(() => {
      realSave();
      const f = JSON.parse(readFileSync(stateFile(), "utf8"));
      onDisk.push({
        status: f.invoices[0].status,
        paidQueued: f.deliveries.some((d: any) => d.event === "invoice.paid" && d.body),
      });
    });
    await s.settler.recheckInvoice(inv.id);
    expect(onDisk.every((x) => (x.status === "paid") === x.paidQueued)).toBe(true);
    expect(onDisk.at(-1)).toEqual({ status: "paid", paidQueued: true });
  });

  it("retries for hours by default", async () => {
    const s = await start({ ...HOOKS, fetchImpl: withHook(() => 500) });
    await s.createInvoice({ amountXno: "5" });
    const d = s.store.pendingDeliveries()[0];
    let hours = 0;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const begin = Date.now();
      for (let i = 0; i < 400 && d.status === "pending"; i++) {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      }
      hours = (Date.now() - begin) / 3_600_000;
    } finally {
      vi.useRealTimers();
    }
    expect(d.attempts).toBeGreaterThan(10);
    expect(hours).toBeGreaterThan(20);
  });

  it("resends a failed delivery through the authenticated endpoint", async () => {
    let status = 500;
    const ids: string[] = [];
    const s = await start({
      ...HOOKS,
      webhookRetryDelaysMs: [0],
      fetchImpl: withHook((p) => (ids.push(p.id), status)),
    });
    await s.createInvoice({ amountXno: "5" });
    await until(() => s.store.listDeliveries()[0].status === "failed");
    const { id } = s.store.listDeliveries()[0];
    const url = `${s.url}/api/webhooks/deliveries/${id}/resend`;
    expect((await fetch(url, { method: "POST" })).status).toBe(401);
    status = 200;
    const headers = { Authorization: `Bearer ${API_KEY}` };
    expect((await fetch(url, { method: "POST", headers })).status).toBe(202);
    await until(() => s.store.listDeliveries()[0].status === "delivered");
    expect(ids).toEqual([id, id]);
    const missing = `${s.url}/api/webhooks/deliveries/wh_${"0".repeat(20)}/resend`;
    expect((await fetch(missing, { method: "POST", headers })).status).toBe(404);
  });

  it("sends the first attempts for one invoice in order and numbers them", async () => {
    const got: Array<[string, number]> = [];
    const s = await start({
      ...HOOKS,
      sweepTo: COLD,
      fetchImpl: withHook((p) => (got.push([p.event, p.sequence]), 200)),
    });
    const inv = await s.createInvoice({ amountXno: "3" });
    for (let i = 0; i < 3; i++) {
      node.pay(inv.depositAddress, xnoToRaw("1"));
      await s.settler.recheckInvoice(inv.id);
    }
    await until(() => got.length === 5);
    expect(got).toEqual([
      ["invoice.created", 1],
      ["invoice.partial", 2],
      ["invoice.partial", 3],
      ["invoice.paid", 4],
      ["invoice.swept", 5],
    ]);
  });
});

describe("S4: RPC errors and closed invoices", () => {
  it("does not expire an invoice because the receivable call failed", async () => {
    let broken = true;
    const s = await start({
      fetchImpl: node.fetch((b) =>
        broken && b.action === "receivable" && b.count === 50 ? { error: "Internal server error" } : undefined
      ),
    });
    const inv = await s.createInvoice({ amountXno: "5", ttlSeconds: 60 });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    nowSec += 120;
    await expect(s.settler.recheckInvoice(inv.id)).rejects.toThrow(/receivable failed/);
    expect(get(s, inv.id).status).toBe("pending");
    broken = false;
    await s.settler.recheckInvoice(inv.id);
    expect(get(s, inv.id).status).toBe("paid");
  });

  it("notices payments to expired and swept addresses through polling, at a slower rate", async () => {
    const s = await start({ sweepTo: COLD });
    const late = await s.createInvoice({ amountXno: "5", ttlSeconds: 60 });
    const twice = await s.createInvoice({ amountXno: "5" });
    node.pay(twice.depositAddress, xnoToRaw("5"));
    nowSec += 120;
    await s.settler.reconcileActiveInvoices();
    expect(get(s, late.id).status).toBe("expired");
    expect(get(s, twice.id).status).toBe("swept");
    await s.settler.reconcileActiveInvoices();

    node.calls.length = 0;
    await s.settler.reconcileActiveInvoices();
    expect(node.calls.length).toBe(0);

    node.now = nowSec;
    node.pay(late.depositAddress, xnoToRaw("5"));
    node.pay(twice.depositAddress, xnoToRaw("5"));
    nowSec += 61;
    await s.settler.reconcileActiveInvoices();
    expect(get(s, late.id).latePayment).toBe(true);
    expect(node.received(COLD)).toBe(xnoToRaw("15"));
  });

  it("keeps retrying a sweep that failed after expiry", async () => {
    let broken = false;
    const s = await start({
      sweepTo: COLD,
      fetchImpl: node.fetch((b) => (broken && b.action === "process" ? new Response("", { status: 502 }) : undefined)),
    });
    const inv = await s.createInvoice({ amountXno: "5", ttlSeconds: 60 });
    node.pay(inv.depositAddress, xnoToRaw("1"));
    nowSec += 120;
    broken = true;
    await s.settler.reconcileActiveInvoices();
    expect(get(s, inv.id).status).toBe("expired");
    broken = false;
    await s.settler.reconcileActiveInvoices();
    expect(node.received(COLD)).toBe(xnoToRaw("1"));
  });
});

describe("S5: deposit address reuse", () => {
  it("requires a state file unless ephemeral is set", async () => {
    await expect(start({ stateFile: undefined })).rejects.toThrow(/stateFile is required/);
    await expect(start({ stateFile: undefined, ephemeral: true })).resolves.toBeTruthy();
  });

  it("skips used addresses after the state file is lost", async () => {
    let s = await start();
    const first = await s.createInvoice({ amountXno: "2" });
    node.pay(first.depositAddress, xnoToRaw("2"));
    await s.settler.recheckInvoice(first.id);
    const unpocketed = await s.createInvoice({ amountXno: "2" });
    node.pay(unpocketed.depositAddress, xnoToRaw("2"));
    const waiting = await s.createInvoice({ amountXno: "2" });
    await stop(s);
    rmSync(stateFile());
    s = await start();
    const next = await s.createInvoice({ amountXno: "2" });
    const old = [first, unpocketed, waiting].map((i) => i.depositAddress);
    expect(old).not.toContain(next.depositAddress);
    await s.settler.recheckInvoice(next.id);
    expect(get(s, next.id).status).toBe("pending");
  });

  it("answers 503 instead of handing out an address nobody could check", async () => {
    const s = await start({ fetchImpl: node.fetch(() => new Response("", { status: 503 })) });
    const res = await fetch(`${s.url}/api/invoices`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ amountXno: "1" }),
    });
    expect(res.status).toBe(503);
    expect(s.store.all().length).toBe(0);
  });
});

describe("S6-S8: counting payments", () => {
  it("S6: counts a payment once when the receivable list is stale", async () => {
    let last: any = null;
    const s = await start({
      fetchImpl: node.fetch((b) => {
        if (b.action !== "receivable") return undefined;
        const r = node.handle(b);
        if (r.blocks) last = r;
        return last ?? r;
      }),
    });
    const inv = await s.createInvoice({ amountXno: "10" });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    for (let i = 0; i < 3; i++) await s.settler.recheckInvoice(inv.id).catch(() => {});
    expect(get(s, inv.id)).toMatchObject({ status: "partial", receivedXno: "5" });
    expect(node.processed.length).toBe(1);
  });

  it("S7: one node alone cannot mark an invoice paid when several are configured", async () => {
    const liar = new MockNode();
    const honest = node.fetch();
    const lying = liar.fetch();
    const s = await start({
      rpcUrl: `${A},${B},${C}`,
      fetchImpl: (input, init) => (String(input) === A ? lying(input, init) : honest(input, init)),
    });
    const inv = await s.createInvoice({ amountXno: "5" });
    liar.pay(inv.depositAddress, xnoToRaw("5"));
    await s.settler.recheckInvoice(inv.id);
    expect(get(s, inv.id)).toMatchObject({ status: "pending", receivedRaw: "0" });
  });

  it("S7: ignores a payment the nodes do not report as confirmed", async () => {
    const s = await start();
    const inv = await s.createInvoice({ amountXno: "5" });
    const hash = node.pay(inv.depositAddress, xnoToRaw("5"), { confirmed: false });
    await s.settler.recheckInvoice(inv.id);
    expect(get(s, inv.id).status).toBe("pending");
    node.blocks.get(hash)!.confirmed = true;
    await s.settler.recheckInvoice(inv.id);
    expect(get(s, inv.id).status).toBe("paid");
  });

  it("S8: does not start a second pass while one is running", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let slow = false;
    let calls = 0;
    const s = await start({
      fetchImpl: node.fetch(async (b) => {
        if (slow && b.action === "receivable") {
          calls++;
          await gate;
        }
        return undefined;
      }),
    });
    await s.createInvoice({ amountXno: "5" });
    slow = true;
    const passes = [s.settler.reconcileActiveInvoices(), s.settler.reconcileActiveInvoices()];
    await until(() => calls === 1);
    release();
    await Promise.all(passes);
    expect(calls).toBe(1);
  });
});

describe("S9: lost broadcast replies", () => {
  for (const [name, reply] of [
    ["timeout/5xx", () => new Response("", { status: 504 })],
    ["Old block", () => ({ error: "Old block" })],
  ] as const) {
    it(`finds the sweep by its own hash after ${name}`, async () => {
      const s = await start({
        sweepTo: COLD,
        fetchImpl: node.fetch((b) => {
          if (b.action !== "process" || b.subtype !== "send") return undefined;
          node.handle(b);
          return reply();
        }),
      });
      const inv = await s.createInvoice({ amountXno: "5" });
      node.pay(inv.depositAddress, xnoToRaw("5"));
      await s.settler.recheckInvoice(inv.id);
      const swept = node.processed.at(-1)!;
      expect(get(s, inv.id)).toMatchObject({
        status: "swept",
        sweepHash: computeStateBlockHash(swept as any),
      });
    });
  }

  it("saves the signed block before broadcast and resolves it after a crash", async () => {
    let savedFirst = false;
    let cut = false;
    const fetchImpl = node.fetch((b) => {
      if (b.action === "process" && b.subtype === "send") {
        const f = JSON.parse(readFileSync(stateFile(), "utf8"));
        savedFirst = f.invoices[0].pendingBlock?.hash === computeStateBlockHash(b.block);
        node.handle(b);
        cut = true;
      }
      return cut ? new Response("", { status: 503 }) : undefined;
    });
    let s = await start({ sweepTo: COLD, fetchImpl });
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    await expect(s.settler.recheckInvoice(inv.id)).rejects.toThrow(/unknown status/);
    expect(savedFirst).toBe(true);
    await stop(s);
    const events: string[] = [];
    s = await start({ ...HOOKS, sweepTo: COLD, fetchImpl: withHook((p) => (events.push(p.event), 200)) });
    await s.settler.reconcileActiveInvoices();
    expect(get(s, inv.id).status).toBe("swept");
    expect(node.received(COLD)).toBe(xnoToRaw("5"));
    await until(() => events.includes("invoice.swept"));
  });

  it("recovers a sweep whose reply an older version lost", async () => {
    let s = await start();
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    await stop(s);
    s = await start({ sweepTo: COLD });
    await s.settler.recheckInvoice(inv.id);
    const { sweepHash } = get(s, inv.id);
    await stop(s);
    const f = JSON.parse(readFileSync(stateFile(), "utf8"));
    f.invoices[0].status = "paid";
    for (const k of ["sweepHash", "sweepHashes", "sweptAt", "pocketedByTx", "receivedAtByTx"]) delete f.invoices[0][k];
    writeFileSync(stateFile(), JSON.stringify(f));
    s = await start({ sweepTo: COLD });
    await s.settler.reconcileActiveInvoices();
    expect(get(s, inv.id)).toMatchObject({ status: "swept", sweepHash });
  });
});

describe("Low findings", () => {
  it("refuses a second sidecar on the same state file and takes over a dead lock", async () => {
    const s = await start();
    await expect(start()).rejects.toThrow(/in use by another sidecar/);
    await stop(s);
    const lock = `${stateFile()}.lock`;
    expect(existsSync(lock)).toBe(false);
    writeFileSync(lock, JSON.stringify({ pid: 2 ** 30, host: hostname(), token: "x" }));
    await stop(await start());
    writeFileSync(lock, JSON.stringify({ pid: 1, host: "another-host", token: "x" }));
    await expect(start()).rejects.toThrow(/in use/);
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    await start();
  });

  it("sweeps a partly paid invoice on request", async () => {
    const s = await start({ sweepTo: COLD });
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("2"));
    await s.settler.recheckInvoice(inv.id);
    expect(node.received(COLD)).toBe(0n);
    await s.settler.sweepInvoice(inv.id);
    expect(node.received(COLD)).toBe(xnoToRaw("2"));
    expect(get(s, inv.id).status).toBe("partial");
    node.pay(inv.depositAddress, xnoToRaw("3"));
    await s.settler.recheckInvoice(inv.id);
    expect(get(s, inv.id)).toMatchObject({ status: "swept", receivedXno: "5" });
    expect(node.received(COLD)).toBe(xnoToRaw("5"));
  });

  it("rejects work below the threshold instead of broadcasting it", async () => {
    const s = await start({
      devPow: false,
      fetchImpl: node.fetch((b) => (b.action === "work_generate" ? { work: "0123456789abcdef" } : undefined)),
    });
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    await expect(s.settler.recheckInvoice(inv.id)).rejects.toThrow(/below the required threshold/);
    expect(node.processed.length).toBe(0);
    expect(get(s, inv.id).status).toBe("paid");
  });

  it("judges lateness by when the payment was made, also after downtime", async () => {
    const s = await start();
    const early = await s.createInvoice({ amountXno: "5", ttlSeconds: 60 });
    const late = await s.createInvoice({ amountXno: "5", ttlSeconds: 60 });
    node.pay(early.depositAddress, xnoToRaw("5"), { at: nowSec + 30 });
    node.pay(late.depositAddress, xnoToRaw("5"), { at: nowSec + 90 });
    nowSec += 600;
    await s.settler.reconcileActiveInvoices();
    expect(get(s, early.id)).toMatchObject({ status: "paid", latePayment: false });
    expect(get(s, late.id)).toMatchObject({ status: "expired", latePayment: true });
  });

  it("archives old closed invoices without ever reusing their address", async () => {
    let s = await start({ archiveAfterDays: 1 });
    const old = await s.createInvoice({ amountXno: "5", ttlSeconds: 60 });
    nowSec += 120;
    await s.settler.reconcileActiveInvoices();
    expect(s.store.all().length).toBe(1);
    nowSec += 2 * 86_400;
    await s.settler.reconcileActiveInvoices();
    expect(s.store.all().length).toBe(0);
    expect(readFileSync(`${stateFile()}.archive.jsonl`, "utf8")).toContain(old.id);
    await stop(s);
    s = await start();
    expect((await s.createInvoice({ amountXno: "5" })).accountIndex).toBe(1);
  });

  it("answers 500, not 400, when an invoice cannot be saved, and keeps no trace of it", async () => {
    const s = await start(HOOKS);
    vi.spyOn(s.store, "save").mockImplementation(() => {
      throw new Error("disk full");
    });
    const res = await fetch(`${s.url}/api/invoices`, {
      method: "POST",
      headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ amountXno: "1" }),
    });
    expect(res.status).toBe(500);
    expect(s.store.all().length).toBe(0);
    expect(s.store.pendingDeliveries().length).toBe(0);
    vi.mocked(s.store.save).mockRestore();
  });

  it("loads a state file written by version 0.1.0 and finishes its pending webhook", async () => {
    let s = await start();
    const inv = await s.createInvoice({ amountXno: "5" });
    await stop(s);
    const f = JSON.parse(readFileSync(stateFile(), "utf8"));
    f.deliveries = [
      { id: `wh_${"a".repeat(20)}`, invoiceId: inv.id, event: "invoice.paid", url: HOOK, attempts: 1, status: "pending", createdAt: 1 },
    ];
    writeFileSync(stateFile(), JSON.stringify(f, null, 2));
    const got: any[] = [];
    s = await start({ ...HOOKS, fetchImpl: withHook((p) => (got.push(p), 200)) });
    await until(() => got.length === 1);
    expect(got[0]).toMatchObject({ id: `wh_${"a".repeat(20)}`, event: "invoice.paid", data: { id: inv.id } });
  });
});
