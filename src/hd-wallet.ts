import { createHash, randomBytes } from "node:crypto";
import { blake2b, bytesToHex, hexToBytes } from "./blake2b";
import { block, wallet } from "./nano-web";
import {
  HEX_128_RE,
  HEX_64_RE,
  normalizeNanoAddress,
} from "./types";

/** Nano mainnet work thresholds (epoch 2) and the light nano-devnet one. */
export const WORK_THRESHOLD_SEND = 0xfffffff800000000n;
export const WORK_THRESHOLD_RECEIVE = 0xfffffe0000000000n;
export const DEV_POW_THRESHOLD = 0xfff0000000000000n;

function bytesToLeUint64(bytes: Uint8Array): bigint {
  let result = 0n;
  for (let i = 7; i >= 0; i--) {
    result = (result << 8n) | BigInt(bytes[i]);
  }
  return result;
}

/** Checks a work nonce locally: blake2b-8(reverse(work) || root) as LE uint64 >= threshold. */
export function isValidWork(rootHex: string, workHex: string, threshold: bigint): boolean {
  if (!HEX_64_RE.test(rootHex) || !/^[0-9a-fA-F]{16}$/.test(workHex)) return false;
  const input = new Uint8Array(40);
  input.set(hexToBytes(workHex).reverse(), 0);
  input.set(hexToBytes(rootHex), 8);
  return bytesToLeUint64(blake2b(input, 8)) >= threshold;
}

export function generateLocalDevWork(
  rootHex: string,
  threshold = DEV_POW_THRESHOLD
): string {
  if (!HEX_64_RE.test(rootHex)) {
    throw new Error("PoW rootHash must be a 64-character hex string");
  }
  const input = new Uint8Array(40);
  input.set(randomBytes(8), 0);
  input.set(hexToBytes(rootHex), 8);
  for (let iter = 0; iter < 250_000; iter++) {
    const digest = blake2b(input, 8);
    if (bytesToLeUint64(digest) >= threshold) {
      const workBytes = new Uint8Array(8);
      for (let i = 0; i < 8; i++) workBytes[i] = input[7 - i];
      return bytesToHex(workBytes, false);
    }
    for (let i = 0; i < 8; i++) {
      input[i] = (input[i] + 1) & 0xff;
      if (input[i] !== 0) break;
    }
  }
  throw new Error("Local dev PoW generation exceeded iteration limit");
}

export interface SignedStateBlock {
  type: "state";
  account: string;
  previous: string;
  representative: string;
  balance: string;
  link: string;
  signature: string;
  work: string;
}

/**
 * Deterministic HD Nano merchant wallet.
 * Keeps seed strictly in private field `#seed` and never returns private keys to callers.
 */
export class HdMerchantWallet {
  readonly #seed: string;
  private readonly isBip39: boolean;
  public readonly seedFingerprint: string;

  constructor(seed: string) {
    const clean = seed.trim();
    if (HEX_128_RE.test(clean)) {
      this.#seed = clean.toUpperCase();
      this.isBip39 = true;
    } else if (HEX_64_RE.test(clean)) {
      this.#seed = clean.toUpperCase();
      this.isBip39 = false;
    } else {
      throw new Error("Merchant seed must be a 64-hex legacy seed or 128-hex BIP39 seed");
    }
    // Non-reversible fingerprint stored in state file so mismatched seeds fail fast on startup.
    this.seedFingerprint = createHash("sha256")
      .update(`nano-merchant-sidecar:${this.#seed}`)
      .digest("hex")
      .slice(0, 16);
  }

  public toJSON() {
    return {
      mode: this.isBip39 ? "bip39-128" : "legacy-64",
      seedFingerprint: this.seedFingerprint,
    };
  }

  private deriveInternal(index: number) {
    if (!Number.isInteger(index) || index < 0 || index > 2_147_483_647) {
      throw new Error(`Invalid HD account index: ${index}`);
    }
    const derived = this.isBip39
      ? wallet.accounts(this.#seed, index, index)[0]
      : wallet.legacyAccounts(this.#seed, index, index)[0];
    return {
      index,
      address: normalizeNanoAddress(derived.address),
      publicKey: derived.publicKey.toUpperCase(),
      privateKey: derived.privateKey.toUpperCase(),
    };
  }

  public deriveDepositAddress(index: number): {
    index: number;
    address: string;
    publicKey: string;
  } {
    const d = this.deriveInternal(index);
    return { index: d.index, address: d.address, publicKey: d.publicKey };
  }

  public signReceive(
    index: number,
    params: {
      walletBalanceRaw: string;
      representativeAddress: string;
      frontier: string;
      transactionHash: string;
      amountRaw: string;
      work: string;
    }
  ): SignedStateBlock {
    const d = this.deriveInternal(index);
    return block.receive(
      {
        walletBalanceRaw: params.walletBalanceRaw,
        toAddress: d.address,
        representativeAddress: normalizeNanoAddress(params.representativeAddress),
        frontier: params.frontier.toUpperCase(),
        transactionHash: params.transactionHash.toUpperCase(),
        amountRaw: params.amountRaw,
        work: params.work.toLowerCase(),
      },
      d.privateKey
    ) as SignedStateBlock;
  }

  public signSend(
    index: number,
    params: {
      walletBalanceRaw: string;
      toAddress: string;
      representativeAddress: string;
      frontier: string;
      amountRaw: string;
      work: string;
    }
  ): SignedStateBlock {
    const d = this.deriveInternal(index);
    return block.send(
      {
        walletBalanceRaw: params.walletBalanceRaw,
        fromAddress: d.address,
        toAddress: normalizeNanoAddress(params.toAddress),
        representativeAddress: normalizeNanoAddress(params.representativeAddress),
        frontier: params.frontier.toUpperCase(),
        amountRaw: params.amountRaw,
        work: params.work.toLowerCase(),
      },
      d.privateKey
    ) as SignedStateBlock;
  }
}
