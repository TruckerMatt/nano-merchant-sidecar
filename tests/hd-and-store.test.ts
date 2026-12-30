import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HdMerchantWallet } from "../src/hd-wallet";
import { InvoiceStore } from "../src/store";
import { xnoToRaw } from "../src/types";

const LEGACY_SEED = "0000000000000000000000000000000000000000000000000000000000000099";
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("HdMerchantWallet & InvoiceStore", () => {
  it("derives unique HD deposit addresses without exposing private keys or seed", () => {
    const w = new HdMerchantWallet(LEGACY_SEED);
    const serialized = JSON.stringify(w);
    expect(serialized).not.toContain(LEGACY_SEED);
    expect(serialized).not.toContain("privateKey");

    const d0 = w.deriveDepositAddress(0);
    const d1 = w.deriveDepositAddress(1);
    expect(d0.address).toMatch(/^nano_/);
    expect(d1.address).toMatch(/^nano_/);
    expect(d0.address).not.toBe(d1.address);
    expect(Object.keys(d0)).toEqual(["index", "address", "publicKey"]);
  });

  it("persists nextAccountIndex atomically and rejects mismatched seed or corrupted state", () => {
    const dir = mkdtempSync(join(tmpdir(), "nano-sidecar-"));
    tempDirs.push(dir);
    const stateFile = join(dir, "state.json");

    const w1 = new HdMerchantWallet(LEGACY_SEED);
    const s1 = new InvoiceStore({ stateFile, seedFingerprint: w1.seedFingerprint });
    const inv0 = s1.allocateIndexAndCreateInvoice({
      deriveAddress: (i) => w1.deriveDepositAddress(i).address,
      amountRaw: xnoToRaw("0.005"),
      ttlSeconds: 900,
      nowSeconds: 1_750_000_000,
      orderId: "ord_1",
    });
    const inv1 = s1.allocateIndexAndCreateInvoice({
      deriveAddress: (i) => w1.deriveDepositAddress(i).address,
      amountRaw: xnoToRaw("0.005"),
      ttlSeconds: 900,
      nowSeconds: 1_750_000_000,
      orderId: "ord_2",
    });
    expect(inv0.accountIndex).toBe(0);
    expect(inv1.accountIndex).toBe(1);
    expect(inv0.depositAddress).not.toBe(inv1.depositAddress);

    // Reload with same seed -> next index MUST be 2 (zero index reuse!)
    const s2 = new InvoiceStore({ stateFile, seedFingerprint: w1.seedFingerprint });
    const inv2 = s2.allocateIndexAndCreateInvoice({
      deriveAddress: (i) => w1.deriveDepositAddress(i).address,
      amountRaw: xnoToRaw("0.005"),
      ttlSeconds: 900,
      nowSeconds: 1_750_000_000,
    });
    expect(inv2.accountIndex).toBe(2);

    // Reload with DIFFERENT seed -> rejected!
    const otherWallet = new HdMerchantWallet("f".repeat(64));
    expect(
      () =>
        new InvoiceStore({
          stateFile,
          seedFingerprint: otherWallet.seedFingerprint,
        })
    ).toThrow(/seedFingerprint/i);

    // Corrupted JSON -> rejected!
    writeFileSync(stateFile, "{bad json", "utf8");
    expect(
      () => new InvoiceStore({ stateFile, seedFingerprint: w1.seedFingerprint })
    ).toThrow();
  });

  it("enforces nextAccountIndex invariants, schema checks, and limit=0 clamping", () => {
    const dir = mkdtempSync(join(tmpdir(), "nano-sidecar-inv-"));
    tempDirs.push(dir);
    const stateFile = join(dir, "state.json");

    const w = new HdMerchantWallet(LEGACY_SEED);
    const s = new InvoiceStore({ stateFile, seedFingerprint: w.seedFingerprint });
    s.allocateIndexAndCreateInvoice({
      deriveAddress: (i) => w.deriveDepositAddress(i).address,
      amountRaw: xnoToRaw("0.01"),
      ttlSeconds: 900,
      nowSeconds: 1_750_000_000,
    });
    s.allocateIndexAndCreateInvoice({
      deriveAddress: (i) => w.deriveDepositAddress(i).address,
      amountRaw: xnoToRaw("0.02"),
      ttlSeconds: 900,
      nowSeconds: 1_750_000_001,
    });

    // limit=0 must clamp to 1, NOT return all invoices
    expect(s.list({ limit: 0 }).length).toBe(1);

    // Reverted nextAccountIndex <= max(accountIndex) must fail closed
    const raw = JSON.parse(readFileSync(stateFile, "utf8")) as {
      nextAccountIndex: number;
      invoices: Array<{ status: string }>;
    };
    raw.nextAccountIndex = 1;
    writeFileSync(stateFile, JSON.stringify(raw), "utf8");
    expect(() => new InvoiceStore({ stateFile, seedFingerprint: w.seedFingerprint })).toThrow(
      /nextAccountIndex/i
    );

    // Invalid status must fail closed
    raw.nextAccountIndex = 2;
    raw.invoices[0].status = "bogus";
    writeFileSync(stateFile, JSON.stringify(raw), "utf8");
    expect(() => new InvoiceStore({ stateFile, seedFingerprint: w.seedFingerprint })).toThrow(
      /invalid invoice record/i
    );
  });
});
