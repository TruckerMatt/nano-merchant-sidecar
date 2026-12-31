// Tests for what an independent review found after the audit fixes. Each fails on the code
// before, except these, which only close gaps in the tests: "with the last block of another
// account", "a node claims to have it", "an unanswered one stays", "for equal payments to two
// invoices", "was on time although" and "are skipped when one node proves their use".
// Three nodes (a, b, c) share one honest ledger; node a lies or fails.
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeStateBlockHash } from "../src/blake2b";
import { lockStateFile } from "../src/lock";
import { block, tools, wallet } from "../src/nano-web";
import { createMerchantSidecar, type MerchantSidecarInstance } from "../src/server";
import { EPOCH_SIGNERS } from "../src/state-block";
import { InvoiceStore } from "../src/store";
import { xnoToRaw, type InvoiceRecord, type MerchantSidecarOptions } from "../src/types";
import { distinctUrls } from "../src/verified-rpc";
import { MockNode } from "./mock-node";

type Json = Record<string, any>;
type Tamper = NonNullable<Parameters<MockNode["fetch"]>[0]>;
const COLD = wallet.legacyAccounts("CC".repeat(32), 0, 0)[0].address;
const STRANGER = wallet.legacyAccounts("DD".repeat(32), 0, 0)[0];
const ABC = "https://a.local,https://b.local,https://c.local";
const HOOK = "http://127.0.0.1:9999/hook";
const HOOKS = { webhookUrl: HOOK, webhookSecret: "whsec_regression_123456", allowLocalhostWebhooks: true };
const ZERO = "0".repeat(64);
const WORK = "0".repeat(16);
const isA = (url: string) => url.includes("a.local");
const down = () => new Response("", { status: 503 });

let dir: string;
let open: MerchantSidecarInstance[] = [];
let nowSec: number;
let node: MockNode;
let events: Array<[string, string]>;
let logged: () => string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sidecar-review-"));
  nowSec = 1_750_000_000;
  node = new MockNode();
  events = [];
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  logged = () => log.mock.calls.join("\n");
});
afterEach(async () => {
  for (const s of open) await s.close();
  open = [];
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const stateFile = () => join(dir, "state.json");
async function start(tamper?: Tamper, options: Partial<MerchantSidecarOptions> = {}) {
  const rpc = node.fetch(tamper);
  const s = await createMerchantSidecar({
    seed: "77".repeat(32),
    apiKey: "k".repeat(32),
    rpcUrl: ABC,
    devPow: true,
    pollIntervalMs: 0,
    port: 0,
    stateFile: stateFile(),
    confirmPollMs: 1,
    nowSeconds: () => nowSec,
    fetchImpl: async (input, init) => {
      if (!String(input).startsWith(HOOK)) return rpc(input, init);
      const p = JSON.parse(String(init?.body));
      events.push([p.data.id, p.event]);
      return new Response("");
    },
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
const recheck = (s: MerchantSidecarInstance, id: string) => s.settler.recheckInvoice(id).catch((e: Error) => e);
/** Changes the only invoice in the state file, as if another version had written it. */
function editState(change: (inv: InvoiceRecord) => void) {
  const f = JSON.parse(readFileSync(stateFile(), "utf8"));
  change(f.invoices[0]);
  writeFileSync(stateFile(), JSON.stringify(f));
}
const keyOf = (address: string) => tools.addressToPublicKey(address).toUpperCase();
const infoOf = (contents: Json) => ({ block_account: contents.account, confirmed: "true", local_timestamp: "1750000000", contents });
const hashOf = (b: unknown) => computeStateBlockHash(b as any)!;
/** Lets node a claim that `blocks` exist and that the last of them is the account's last one. */
const claims = (blocks: () => Json[]): Tamper => (b, url) => {
  if (!isA(url)) return undefined;
  if (b.action === "process") return { hash: hashOf(b.block) };
  const list = blocks();
  if (b.action === "account_info" && list.at(-1)?.account === b.account) return { frontier: hashOf(list.at(-1)), balance: "0" };
  const found = b.action === "block_info" && list.find((x) => hashOf(x) === b.hash);
  return found ? infoOf(found) : undefined;
};
const invent = (account: string, balance = xnoToRaw("100")) => ({
  type: "state", account, previous: "12".repeat(32), representative: account, balance: balance.toString(),
  link: "34".repeat(32), signature: "AB".repeat(64), work: WORK,
});

describe("One node cannot make an invoice look paid", () => {
  it("by inventing a balance and accepting our receive block on top of it", async () => {
    const seen: Json[] = [];
    const s = await start((b, url) => {
      if (isA(url) && b.action === "process") seen.push(b.block);
      return claims(() => seen)(b, url);
    });
    const inv = await s.createInvoice({ amountXno: "50" });
    seen.push(invent(inv.depositAddress));
    node.pay(inv.depositAddress, 1n);
    for (let i = 0; i < 4; i++) await recheck(s, inv.id);
    expect(get(s, inv.id)).toMatchObject({ status: "partial", receivedRaw: "1" });
    expect(node.accounts.get(keyOf(inv.depositAddress))?.balance).toBe(1n);
  });

  it("by listing a payment again that an older version pocketed without a record", async () => {
    let s = await start();
    const inv = await s.createInvoice({ amountXno: "1" });
    const hash = node.pay(inv.depositAddress, xnoToRaw("0.6"));
    await recheck(s, inv.id);
    await stop(s);
    editState((i) => delete i.pocketedByTx);
    const seen: Json[] = [];
    const lie = claims(() => seen);
    s = await start((b, url) => {
      if (isA(url) && b.action === "process") seen.push(b.block);
      if (isA(url) && b.action === "receivable") return { blocks: { [hash]: { amount: "1" } } };
      return lie(b, url);
    });
    for (let i = 0; i < 4; i++) await recheck(s, inv.id);
    expect(get(s, inv.id)).toMatchObject({ status: "partial", receivedXno: "0.6" });
    expect(seen).toEqual([]);
  });

  it("by listing a payment that was made to another invoice", async () => {
    let hash = "";
    const s = await start((b, url) => (hash && isA(url) && b.action === "receivable" ? { blocks: { [hash]: {} } } : undefined));
    const mine = await s.createInvoice({ amountXno: "5" });
    const other = await s.createInvoice({ amountXno: "5" });
    const paid = node.pay(other.depositAddress, xnoToRaw("5"));
    await recheck(s, other.id);
    hash = paid;
    for (let i = 0; i < 2; i++) await recheck(s, mine.id);
    expect(get(s, other.id).status).toBe("paid");
    expect(get(s, mine.id)).toMatchObject({ status: "pending", receivedRaw: "0" });
  });

  it("with a last block that our key did not sign, even when it is the only node", async () => {
    let fake: Json[] = [];
    const s = await start((b, url) => claims(() => fake)(b, url), { rpcUrl: "https://a.local" });
    const inv = await s.createInvoice({ amountXno: "50" });
    fake = [invent(inv.depositAddress)];
    expect(String(await recheck(s, inv.id))).toMatch(/not signed by its account/);
    expect(get(s, inv.id)).toMatchObject({ status: "pending", receivedRaw: "0" });
  });

  it("with the last block of another account", async () => {
    let rich = "";
    const s = await start((b) => (rich && b.action === "account_info" ? { frontier: rich } : undefined));
    const other = await s.createInvoice({ amountXno: "50" });
    node.pay(other.depositAddress, xnoToRaw("50"));
    await recheck(s, other.id);
    const inv = await s.createInvoice({ amountXno: "50" });
    rich = node.accounts.get(keyOf(other.depositAddress))!.frontier;
    expect(String(await recheck(s, inv.id))).toMatch(/another account/);
    expect(get(s, inv.id)).toMatchObject({ status: "pending", receivedRaw: "0" });
  });
});

describe("Money is not stranded by a node that falsely accepts our blocks", () => {
  it("records a receive or a sweep only once a quorum confirms it", async () => {
    let honest = false;
    const s = await start(
      (b, url) => (b.action !== "process" || honest ? undefined : isA(url) ? { hash: hashOf(b.block) } : down()),
      { sweepTo: COLD }
    );
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    await recheck(s, inv.id);
    expect(get(s, inv.id)).toMatchObject({ status: "paid", receiveHashes: [], sweepHashes: [] });
    honest = true;
    await recheck(s, inv.id);
    expect(get(s, inv.id).status).toBe("swept");
    expect(node.received(COLD)).toBe(xnoToRaw("5"));
  });

  it("does not report a sweep that a single node confirms", async () => {
    const shown: Json[] = [];
    let alone = true;
    // Node a accepts the sweep and shows it as confirmed. The others never get it.
    const s = await start((b, url) => {
      if (!alone) return undefined;
      if (b.action === "process" && b.subtype === "send") {
        if (!isA(url)) return down();
        shown.push(b.block);
        return { hash: hashOf(b.block) };
      }
      const found = isA(url) && b.action === "block_info" && shown.find((x) => hashOf(x) === b.hash);
      return found ? infoOf(found) : undefined;
    }, { ...HOOKS, sweepTo: COLD });
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    const sweptEvents = () => s.store.listDeliveries().filter((d) => d.event === "invoice.swept").length;
    // First as a new block, then as one left over from an earlier pass.
    for (let i = 0; i < 2; i++) {
      expect(String(await recheck(s, inv.id))).toMatch(/only 1 of 2 needed nodes confirm it/);
      expect(shown.length).toBe(i + 1);
      expect(get(s, inv.id)).toMatchObject({ status: "paid", sweepHashes: [], pendingBlock: { kind: "sweep" } });
      expect(sweptEvents()).toBe(0);
    }
    alone = false;
    await recheck(s, inv.id);
    expect(get(s, inv.id).status).toBe("swept");
    expect(sweptEvents()).toBe(1);
    expect(node.received(COLD)).toBe(xnoToRaw("5"));
  });

  for (const liarStays of [true, false]) {
    it(`repairs blocks that an older version recorded falsely, ${liarStays ? "while" : "after"} the node lies`, async () => {
      let s = await start((b) => (b.action === "process" ? down() : undefined), { sweepTo: COLD });
      const inv = await s.createInvoice({ amountXno: "5" });
      const source = node.pay(inv.depositAddress, xnoToRaw("5"));
      await recheck(s, inv.id);
      const { hash, block: receive } = get(s, inv.id).pendingBlock!;
      await stop(s);
      editState((i) => {
        delete i.pendingBlock;
        delete i.needsSettlement;
        Object.assign(i, {
          status: "swept", receiveHashes: [hash], pocketedByTx: { [source]: hash }, sweepHash: "AB".repeat(32),
          sweepHashes: ["AB".repeat(32)], sweptAt: nowSec,
        });
      });
      const lie = claims(() => [receive]);
      s = await start((b, url) => (liarStays && b.action !== "process" ? lie(b, url) : undefined), {
        sweepTo: COLD, archiveAfterDays: 1,
      });
      nowSec += 90_000;
      await s.settler.reconcileActiveInvoices();
      await s.settler.reconcileActiveInvoices();
      expect(node.received(COLD)).toBe(xnoToRaw("5"));
      expect(get(s, inv.id)).toMatchObject({ status: "swept", receivedXno: "5", receiveHashes: [hash] });
      expect(node.blocks.has(get(s, inv.id).sweepHash!)).toBe(true);
      node.pay(inv.depositAddress, xnoToRaw("2"));
      await recheck(s, inv.id);
      expect(node.received(COLD)).toBe(xnoToRaw("7"));
    });
  }

  it("repairs a false receive on an opened account as well", async () => {
    let s = await start();
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("1"));
    await recheck(s, inv.id);
    await stop(s);
    s = await start((b) => (b.action === "process" ? down() : undefined));
    const source = node.pay(inv.depositAddress, xnoToRaw("4"));
    await recheck(s, inv.id);
    const { hash, block: receive } = get(s, inv.id).pendingBlock!;
    await stop(s);
    editState((i) => {
      delete i.pendingBlock;
      i.receiveHashes.push(hash);
      i.pocketedByTx![source] = hash;
    });
    s = await start((b, url) => (isA(url) && b.hash === hash ? infoOf(receive) : undefined));
    await recheck(s, inv.id);
    expect(node.accounts.get(keyOf(inv.depositAddress))?.balance).toBe(xnoToRaw("5"));
  });

  it("does not archive an invoice before a quorum showed that nothing is left on it", async () => {
    const s = await start((b, url) => (b.action === "account_info" && !isA(url) && armed ? down() : undefined), {
      archiveAfterDays: 1,
    });
    var armed = false;
    const inv = await s.createInvoice({ amountXno: "5", ttlSeconds: 60 });
    nowSec += 61;
    await s.settler.reconcileActiveInvoices();
    expect(get(s, inv.id).status).toBe("expired");
    await stop(s);
    armed = true;
    nowSec += 2 * 86_400;
    const again = await start((b, url) => (b.action === "account_info" && !isA(url) && armed ? down() : undefined), {
      archiveAfterDays: 1,
    });
    await again.settler.reconcileActiveInvoices();
    expect(again.store.all().length).toBe(1);
    armed = false;
    nowSec += 86_400;
    await again.settler.reconcileActiveInvoices();
    expect(again.store.all().length).toBe(0);
  });
});

describe("A refused block does not hold up its invoice", () => {
  /** An invoice whose saved receive block can never confirm: another wallet with our seed was faster. */
  async function outrun() {
    const s = await start((b) => (b.action === "process" ? down() : undefined));
    const inv = await s.createInvoice({ amountXno: "5" });
    const source = node.pay(inv.depositAddress, xnoToRaw("5"));
    await recheck(s, inv.id);
    const pending = get(s, inv.id).pendingBlock!;
    const other = s.wallet.signReceive(inv.accountIndex, {
      walletBalanceRaw: "0", representativeAddress: COLD, frontier: ZERO, transactionHash: source,
      amountRaw: xnoToRaw("5").toString(), work: WORK,
    });
    expect(node.handle({ action: "process", block: other }).hash).toBeTruthy();
    await stop(s);
    return { inv, pending };
  }
  const isC = (url: string) => url.includes("c.local");
  const cases: Array<[string, (pending: Json) => Tamper]> = [
    ["a node is dead", () => (_b, url) => (isC(url) ? down() : undefined)],
    ["a node takes no blocks", () => (b, url) => (isC(url) && b.action === "process" ? new Response("", { status: 403 }) : undefined)],
    ["only one node takes blocks", () => (b, url) => (!isA(url) && b.action === "process" ? new Response("", { status: 403 }) : undefined)],
    ["a node claims to have it", (p) => (b, url) => (isA(url) ? (b.action === "process" ? { hash: p.hash } : b.hash === p.hash ? infoOf(p.block) : undefined) : undefined)],
  ];
  for (const [name, tamper] of cases) {
    it(`when another block took its place and ${name}`, async () => {
      const { inv, pending } = await outrun();
      const s = await start(tamper(pending), { sweepTo: COLD });
      for (let i = 0; i < 2; i++) await recheck(s, inv.id);
      expect(get(s, inv.id).pendingBlock).toBeUndefined();
      expect(get(s, inv.id)).toMatchObject({ status: "swept", receivedXno: "5" });
      expect(node.received(COLD)).toBe(xnoToRaw("5"));
    });
  }

  it("when one of two nodes refuses it, the other takes no blocks, and nobody has it", async () => {
    let refuse = true;
    const s = await start(
      (b, url) =>
        b.action !== "process" ? undefined : !isA(url) ? new Response("", { status: 403 }) : refuse ? { error: "Block work is less than threshold" } : undefined,
      { rpcUrl: "https://a.local,https://b.local", sweepTo: COLD }
    );
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    expect(String(await recheck(s, inv.id))).toMatch(/was rejected/);
    expect(get(s, inv.id).pendingBlock).toBeUndefined();
    refuse = false;
    await recheck(s, inv.id);
    expect(node.received(COLD)).toBe(xnoToRaw("5"));
  });

  it("but an unanswered one stays, and is found below later blocks", async () => {
    const s = await start((b) => (b.action === "process" ? down() : undefined));
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    await recheck(s, inv.id);
    const pending = get(s, inv.id).pendingBlock!;
    await recheck(s, inv.id);
    expect(get(s, inv.id).pendingBlock).toEqual(pending);
    await stop(s);
    // It arrives after all, and another wallet adds a block on top.
    node.handle({ action: "process", block: pending.block });
    const send = s.wallet.signSend(inv.accountIndex, {
      walletBalanceRaw: xnoToRaw("5").toString(), toAddress: COLD, representativeAddress: COLD, frontier: pending.hash,
      amountRaw: xnoToRaw("1").toString(), work: WORK,
    });
    expect(node.handle({ action: "process", block: send }).hash).toBeTruthy();
    // Nobody can show it by its confirmed flag any more, only by its place in the chain.
    const later = await start((b) => (b.hash === pending.hash ? { ...node.handle(b), confirmed: "false" } : undefined));
    await recheck(later, inv.id);
    expect(get(later, inv.id)).toMatchObject({ status: "paid", receiveHashes: [pending.hash] });
    expect(get(later, inv.id).pendingBlock).toBeUndefined();
  });
});

it("signs nothing while the nodes name different last blocks", async () => {
  let older = "";
  const s = await start((b, url) =>
    older && b.action === "account_info" ? (isA(url) ? { frontier: older } : url.includes("b.local") ? down() : undefined) : undefined);
  const inv = await s.createInvoice({ amountXno: "5" });
  for (let i = 0; i < 2; i++) {
    node.pay(inv.depositAddress, xnoToRaw("1"));
    await recheck(s, inv.id);
  }
  // Both are confirmed blocks of ours, but node a is one behind and node b does not answer.
  older = get(s, inv.id).receiveHashes[0];
  node.pay(inv.depositAddress, xnoToRaw("1"));
  node.calls.length = 0;
  expect(String(await recheck(s, inv.id))).toMatch(/Fewer than 2 RPC nodes agree on the last block/);
  expect(node.calls.filter((c) => c.action === "process")).toEqual([]);
  expect(get(s, inv.id).pendingBlock).toBeUndefined();
  older = "";
  await recheck(s, inv.id);
  expect(node.accounts.get(keyOf(inv.depositAddress))?.balance).toBe(xnoToRaw("3"));
});

// The hash of a block covers its account, previous block, balance and link. Every invoice has
// its own account, so two invoices can never share a block; one invoice could see one twice.
describe("A block settles one thing once", () => {
  it("for equal payments to two invoices", async () => {
    const s = await start(undefined, { ...HOOKS, sweepTo: COLD });
    const both = [await s.createInvoice({ amountXno: "5" }), await s.createInvoice({ amountXno: "5" })];
    for (const inv of both) node.pay(inv.depositAddress, xnoToRaw("5"));
    for (const inv of both) await recheck(s, inv.id);
    const hashes = both.flatMap((i) => [...get(s, i.id).receiveHashes, ...get(s, i.id).sweepHashes!]);
    expect(new Set(hashes).size).toBe(4);
    expect(node.received(COLD)).toBe(xnoToRaw("10"));
  });

  it("when the nodes lag one block behind after a sweep, also after a restart", async () => {
    let s = await start(undefined, { ...HOOKS, sweepTo: COLD });
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    await recheck(s, inv.id);
    const before = structuredClone(get(s, inv.id));
    await stop(s);
    node.calls.length = 0;
    s = await start((b) => (b.action === "account_info" ? { frontier: before.receiveHashes[0] } : undefined), { ...HOOKS, sweepTo: COLD });
    nowSec += 61;
    expect(String(await recheck(s, inv.id))).toMatch(/lag behind/);
    expect(node.calls.filter((c) => c.action === "process")).toEqual([]);
    expect(get(s, inv.id)).toEqual(before);
    expect(s.store.listDeliveries().filter((d) => d.event === "invoice.swept").length).toBe(1);
  });
});

describe("Listing payments", () => {
  it("does not expire a paid invoice because one node hides the payment", async () => {
    const s = await start((b, url) => (isA(url) && b.action === "receivable" ? { blocks: "" } : undefined));
    const inv = await s.createInvoice({ amountXno: "5", ttlSeconds: 60 });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    nowSec += 61;
    await recheck(s, inv.id);
    expect(get(s, inv.id)).toMatchObject({ status: "paid", latePayment: false });
    expect(node.accounts.get(keyOf(inv.depositAddress))?.balance).toBe(xnoToRaw("5"));
  });

  it("asks every node before an invoice expires, also when a quorum lists nothing", async () => {
    const s = await start(async (b, url) => {
      if (b.action !== "receivable" || b.count !== 50) return undefined;
      if (!url.includes("c.local")) return { blocks: "" };
      // Answers last, and is the only one to list the payment.
      await new Promise((r) => setTimeout(r, 50));
      return undefined;
    });
    const inv = await s.createInvoice({ amountXno: "5", ttlSeconds: 60 });
    node.pay(inv.depositAddress, xnoToRaw("5"));
    nowSec += 61;
    await recheck(s, inv.id);
    expect(get(s, inv.id)).toMatchObject({ status: "paid", latePayment: false });
  });

  it("does not expire an invoice on the word of fewer nodes than the quorum", async () => {
    const s = await start((b, url) => (!isA(url) && b.action === "receivable" && b.count === 50 ? down() : undefined));
    const inv = await s.createInvoice({ amountXno: "5", ttlSeconds: 60 });
    nowSec += 61;
    expect(String(await recheck(s, inv.id))).toMatch(/Only 1 of 2 needed/);
    expect(get(s, inv.id).status).toBe("pending");
  });

  for (const [name, paidAt, lie, late] of [
    ["late", 90, "1", true],
    ["on time", 30, "1750000500", false],
  ] as const) {
    it(`knows that a payment was ${name} although one node gives another time`, async () => {
      const s = await start((b, url) =>
        isA(url) && b.action === "block_info" ? { ...node.handle(b), local_timestamp: lie } : undefined);
      const inv = await s.createInvoice({ amountXno: "5", ttlSeconds: 60 });
      node.pay(inv.depositAddress, xnoToRaw("5"), { at: nowSec + paidAt });
      nowSec += 600;
      await recheck(s, inv.id);
      expect(get(s, inv.id)).toMatchObject({ status: late ? "expired" : "paid", latePayment: late });
    });
  }

  it("says so when too few nodes confirm a listed payment", async () => {
    const s = await start((b, url) => {
      const r = b.action === "block_info" ? node.handle(b) : undefined;
      return r && !isA(url) ? { ...r, confirmed: "false" } : undefined;
    });
    const inv = await s.createInvoice({ amountXno: "5" });
    const hash = node.pay(inv.depositAddress, xnoToRaw("5"));
    for (let i = 0; i < 3; i++) await recheck(s, inv.id);
    expect(logged().split(hash).length).toBe(2);
    expect(logged()).toMatch(/fewer than the 2 needed/);
  });

  it("reports money that arrives after an invoice was paid or expired, without a sweep address", async () => {
    const s = await start(undefined, HOOKS);
    const paid = await s.createInvoice({ amountXno: "5" });
    const expired = await s.createInvoice({ amountXno: "5", ttlSeconds: 60 });
    node.pay(paid.depositAddress, xnoToRaw("5"));
    await recheck(s, paid.id);
    nowSec += 61;
    await recheck(s, expired.id);
    for (const inv of [paid, expired]) {
      node.pay(inv.depositAddress, xnoToRaw("1"));
      await recheck(s, inv.id);
      await recheck(s, inv.id);
    }
    expect(get(s, paid.id)).toMatchObject({ status: "paid", overpaidRaw: xnoToRaw("1").toString() });
    for (let i = 0; i < 200 && events.length < 6; i++) await new Promise((r) => setTimeout(r, 5));
    const of = (id: string) => events.filter(([i]) => i === id).map(([, e]) => e);
    expect(of(paid.id)).toEqual(["invoice.created", "invoice.paid", "invoice.extra_payment"]);
    expect(of(expired.id)).toEqual(["invoice.created", "invoice.expired", "invoice.extra_payment"]);
  });
});

describe("New deposit addresses", () => {
  it("are not blocked by one node that calls every address used", async () => {
    const send = block.send({
      walletBalanceRaw: "10", fromAddress: STRANGER.address, toAddress: COLD, representativeAddress: COLD,
      frontier: "12".repeat(32), amountRaw: "10", work: WORK,
    }, STRANGER.privateKey);
    for (const lie of ["account_info", "receivable"]) {
      const s = await start((b, url) => {
        if (!isA(url)) return undefined;
        const fake = invent(b.account ?? COLD);
        if (b.action === "block_info") return infoOf(b.hash === hashOf(send) ? send : fake);
        if (b.action !== lie) return undefined;
        return lie === "receivable" ? { blocks: { [hashOf(send)]: {} } } : { frontier: hashOf(fake) };
      }, { stateFile: undefined, ephemeral: true });
      expect((await s.createInvoice({ amountXno: "5" })).accountIndex).toBe(0);
    }
  });

  it("are skipped when one node proves their use and another one hides it", async () => {
    const first = await start(undefined, { stateFile: undefined, ephemeral: true });
    const used = await first.createInvoice({ amountXno: "5" });
    node.pay(used.depositAddress, xnoToRaw("5"));
    await recheck(first, used.id);
    const s = await start(
      (b, url) => (isA(url) && b.action === "account_info" ? { error: "Account not found" } : undefined),
      { stateFile: undefined, ephemeral: true, rpcUrl: "https://a.local,https://b.local" });
    expect((await s.createInvoice({ amountXno: "5" })).depositAddress).not.toBe(used.depositAddress);
  });
});

it("settles an account whose last block is a genuine epoch block, and no other unsigned one", async () => {
  const LINK = Object.keys(EPOCH_SIGNERS)[1];
  const epochSigners = { [LINK]: keyOf(STRANGER.address) };
  const s = await start(undefined, { epochSigners, sweepTo: COLD });
  const upgrade = (address: string, key: string) => {
    const head = node.accounts.get(keyOf(address))!;
    const contents: Json = block.receive({
      walletBalanceRaw: head.balance.toString(), toAddress: address, representativeAddress: head.representative,
      frontier: head.frontier, transactionHash: LINK, amountRaw: "0", work: WORK,
    }, key);
    node.blocks.set(hashOf(contents), { contents, subtype: "receive", amount: 0n, confirmed: true, timestamp: nowSec });
    head.frontier = hashOf(contents);
  };
  for (const [key, status] of [[STRANGER.privateKey, "swept"], ["EE".repeat(32), "paid"]] as const) {
    const inv = await s.createInvoice({ amountXno: "5" });
    node.pay(inv.depositAddress, xnoToRaw("2"));
    await recheck(s, inv.id);
    upgrade(inv.depositAddress, key);
    node.pay(inv.depositAddress, xnoToRaw("3"));
    await recheck(s, inv.id);
    expect(get(s, inv.id).status).toBe(status);
  }
  expect(node.received(COLD)).toBe(xnoToRaw("5"));
});

it("counts one node once, however its URL is written", async () => {
  expect(distinctUrls("https://x.org, https://X.org/,https://x.org:443,https://y.org/a/,https://y.org/a")).toEqual([
    "https://x.org", "https://y.org/a/",
  ]);
  await expect(start(undefined, { rpcUrl: "https://a.local,https://a.local/", rpcQuorum: 2 })).rejects.toThrow(/distinct/);
});

describe("The state file's lock", () => {
  it("is noticed when lost: nothing more is written, and the sidecar stops", async () => {
    const onStateFileLost = vi.fn();
    const s = await start(undefined, { onStateFileLost });
    await s.createInvoice({ amountXno: "5" });
    const saved = readFileSync(stateFile(), "utf8");
    const other = JSON.stringify({ pid: process.pid, host: "elsewhere", token: "other" });
    writeFileSync(`${stateFile()}.lock`, other);
    await expect(s.createInvoice({ amountXno: "5" })).rejects.toThrow(/took over/);
    for (let i = 0; i < 200 && !onStateFileLost.mock.calls.length; i++) await new Promise((r) => setTimeout(r, 5));
    expect(onStateFileLost).toHaveBeenCalledTimes(1);
    expect(readFileSync(stateFile(), "utf8")).toBe(saved);
    expect(readFileSync(`${stateFile()}.lock`, "utf8")).toBe(other);
    await expect(fetch(`${s.url}/health`)).rejects.toThrow();
  });

  it("is never taken from a live process, however old it looks", () => {
    const lock = `${stateFile()}.lock`;
    writeFileSync(lock, JSON.stringify({ pid: process.ppid, host: hostname(), token: "x" }));
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    expect(() => lockStateFile(stateFile())).toThrow(/in use/);
  });
});

it("adds up whatever one node says while another one drops replies", async () => {
  const seed = Number(process.env.FUZZ_SEED ?? 1);
  let x = seed * 7919;
  const rnd = (n: number) => ((x = (x * 1103515245 + 12345) % 2147483648) >> 8) % n;
  const seen: Json[] = [];
  const tamper: Tamper = (b, url) => {
    if (url.includes("b.local")) return rnd(6) === 0 ? down() : undefined;
    if (!isA(url)) return undefined;
    if (b.action === "process") seen.push(b.block);
    switch (rnd(7)) {
      case 0: return b.action === "process" ? { hash: hashOf(b.block) } : undefined;
      case 1: return b.action === "process" ? { error: "Fork" } : { error: "Block not found" };
      case 2: return b.action === "account_info" ? { error: "Account not found" } : undefined;
      case 3: return b.action === "receivable" ? { blocks: "" } : undefined;
      case 4: return b.action === "receivable" ? { blocks: Object.fromEntries([...node.blocks.keys()].slice(-9).map((h) => [h, {}])) } : undefined;
      case 5: return claims(() => seen)(b, url);
      default: return undefined;
    }
  };
  let s = await start(tamper, { sweepTo: COLD });
  const paid = new Map<string, bigint>();
  for (let round = 0; round < Number(process.env.FUZZ_ROUNDS ?? 12); round++) {
    const inv = await s.createInvoice({ amountXno: "3" });
    paid.set(inv.id, 0n);
    for (let i = 0; i < 3; i++) {
      const id = [...paid.keys()][rnd(paid.size)];
      const amount = xnoToRaw(String(1 + rnd(3)));
      node.pay(get(s, id).depositAddress, amount);
      paid.set(id, paid.get(id)! + amount);
      nowSec += 61;
      await s.settler.reconcileActiveInvoices();
      for (const [k, total] of paid) expect(BigInt(get(s, k).receivedRaw) <= total).toBe(true);
    }
    if (rnd(3) === 0) {
      await stop(s);
      s = await start(tamper, { sweepTo: COLD });
    }
  }
  await stop(s);
  s = await start(undefined, { sweepTo: COLD });
  for (let i = 0; i < 3; i++) for (const id of paid.keys()) await recheck(s, id);
  let total = 0n;
  for (const [id, amount] of paid) {
    expect(get(s, id).receivedRaw).toBe(amount.toString());
    if (amount >= xnoToRaw("3")) expect(["swept", "expired"]).toContain(get(s, id).status);
    total += amount;
  }
  const kept = [...paid.keys()].reduce((n, id) => n + (node.accounts.get(keyOf(get(s, id).depositAddress))?.balance ?? 0n), 0n);
  expect(node.received(COLD) + kept).toBe(total);
  for (const inv of s.store.all()) {
    for (const h of [...inv.receiveHashes, ...(inv.sweepHashes ?? [])]) expect(node.blocks.has(h)).toBe(true);
  }
}, 60_000);
