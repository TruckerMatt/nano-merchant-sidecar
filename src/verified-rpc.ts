import type { SignedStateBlock } from "./hd-wallet";
import {
  addressKey,
  assertGenuine,
  isDefiniteRejection,
  LegacyBlockError,
  verifyStateBlockInfo,
  ZERO_HASH,
  type BroadcastOutcome,
  type VerifiedStateBlock,
} from "./state-block";
import { HEX_64_RE } from "./types";

export type RpcReply = Record<string, unknown>;

const CONFIRM_POLLS = 10;
const NOT_FOUND_RE = /account not found/i;

/** One entry per node: https://x and https://x/ are the same one. */
export function distinctUrls(urls: string): string[] {
  const seen = new Map<string, string>();
  for (const url of urls.split(",").map((s) => s.trim()).filter(Boolean)) {
    let key = url;
    try {
      const u = new URL(url);
      key = `${u.protocol}//${u.host.replace(/\.(?=:|$)/, "")}${u.pathname.replace(/\/+$/, "")}${u.search}`;
    } catch {
      // Fails when it is called
    }
    if (!seen.has(key)) seen.set(key, url);
  }
  return [...seen.values()];
}

function isConfirmed(info: RpcReply): boolean {
  return info.confirmed === true || info.confirmed === "true";
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export interface VerifiedRpcOptions {
  urls: string;
  /** Distinct nodes that must agree (default: 2, or 1 with one URL). */
  quorum?: number;
  /** One POST to one node. Throws on network errors, non-2xx replies and non-object JSON. */
  call: (url: string, body: Record<string, unknown>) => Promise<RpcReply>;
  /** Pause between looks for the confirmation of a block just sent (default: 500 ms). */
  confirmPollMs?: number;
  /** Epoch link -> public key of its signer. Only needed for networks other than the live one. */
  epochSigners?: Readonly<Record<string, string>>;
}

/** What the nodes know about one block. A node that gives no usable answer counts nowhere. */
export interface BlockHolders {
  held: number;
  confirmed: number;
  /** Nodes that answered "Block not found". */
  missing: number;
}

/**
 * Nano RPC client that trusts no single node. Block data counts only when the block's hash,
 * recomputed here, proves it; "confirmed" counts only when `quorum` nodes say so.
 */
export class VerifiedRpc {
  public readonly urls: string[];
  public readonly quorum: number;
  private readonly call: VerifiedRpcOptions["call"];
  private readonly confirmPollMs: number;
  private readonly epochSigners?: Readonly<Record<string, string>>;

  constructor(options: VerifiedRpcOptions) {
    this.urls = distinctUrls(options.urls);
    if (this.urls.length === 0) throw new Error("At least one Nano RPC URL is required");
    const quorum = options.quorum ?? Math.min(2, this.urls.length);
    if (!Number.isInteger(quorum) || quorum < 1 || quorum > this.urls.length) {
      throw new Error("rpcQuorum must be between 1 and the number of distinct RPC URLs");
    }
    this.quorum = quorum;
    this.call = options.call;
    this.confirmPollMs = options.confirmPollMs ?? 500;
    this.epochSigners = options.epochSigners;
  }

  private blockInfo(url: string, hash: string): Promise<RpcReply> {
    return this.call(url, { action: "block_info", json_block: "true", hash });
  }

  /** The block from the first node that has it, `first` being asked before the others. */
  public async getBlock(
    hash: string,
    check?: (block: VerifiedStateBlock) => Promise<void>,
    first?: string
  ): Promise<VerifiedStateBlock> {
    let lastError: unknown;
    for (const url of first ? [first, ...this.urls.filter((u) => u !== first)] : this.urls) {
      try {
        const block = verifyStateBlockInfo(await this.blockInfo(url, hash), hash);
        await check?.(block);
        return block;
      } catch (err) {
        lastError = err;
        // The node that is asked first answers for itself.
        if (first && url === first && err instanceof LegacyBlockError) throw err;
      }
    }
    throw lastError;
  }

  /**
   * Throws unless the block's account signed it, or it is a genuine epoch block. The signature
   * is not part of the hash, so a node may attach a wrong one to a real block: ask the next.
   */
  private assertGenuine(block: VerifiedStateBlock): Promise<void> {
    return assertGenuine(
      block,
      (hash) => this.getBlock(hash, (b) => this.assertGenuine(b)),
      this.epochSigners
    );
  }

  /**
   * Asks all nodes at once and returns the first answer that `quorum` of them give, so a slow
   * or lying node neither decides nor delays the result.
   */
  private agreed<T>(what: string, read: (url: string) => Promise<T>, keyOf: (value: T) => string): Promise<T> {
    return new Promise((resolve, reject) => {
      const votes = new Map<string, number>();
      let open = this.urls.length;
      let reason = "";
      for (const url of this.urls) {
        read(url)
          .then(
            (value) => {
              const key = keyOf(value);
              votes.set(key, (votes.get(key) ?? 0) + 1);
              if (votes.get(key)! >= this.quorum) resolve(value);
            },
            (err) => {
              reason = ` (${message(err)})`;
            }
          )
          .finally(() => {
            if (--open === 0) {
              reject(new Error(`Fewer than ${this.quorum} RPC nodes agree on ${what}${reason}`));
            }
          });
      }
    });
  }

  /** One node's word on the account's last block. Its hash, owner and signature are checked. */
  private async readFrontier(
    url: string,
    address: string,
    needConfirmed: boolean
  ): Promise<VerifiedStateBlock | null> {
    const info = await this.call(url, { action: "account_info", account: address });
    if (typeof info.error === "string") {
      if (NOT_FOUND_RE.test(info.error)) return null;
      throw new Error(`account_info failed: ${info.error}`);
    }
    if (typeof info.frontier !== "string" || !HEX_64_RE.test(info.frontier)) {
      throw new Error("account_info returned no valid frontier");
    }
    const reply = await this.blockInfo(url, info.frontier);
    const block = verifyStateBlockInfo(reply, info.frontier);
    if (block.accountKey !== addressKey(address)) {
      throw new Error("account_info returned the frontier of another account");
    }
    if (needConfirmed && !isConfirmed(reply)) {
      throw new Error("the last block is not confirmed yet");
    }
    await this.assertGenuine(block);
    return block;
  }

  /**
   * The account's last block as `quorum` nodes confirm it, or null when they agree that the
   * account is not opened.
   */
  public getFrontier(address: string): Promise<VerifiedStateBlock | null> {
    return this.agreed(
      `the last block of ${address}`,
      (url) => this.readFrontier(url, address, true),
      (block) => block?.hash ?? "unopened"
    );
  }

  /** Asks every node about a block; stops as soon as a quorum confirms it. */
  public holders(hash: string): Promise<BlockHolders> {
    return new Promise((resolve) => {
      const count: BlockHolders = { held: 0, confirmed: 0, missing: 0 };
      let open = this.urls.length;
      for (const url of this.urls) {
        this.blockInfo(url, hash)
          .then((info) => {
            if (typeof info.error === "string") {
              if (/block not found/i.test(info.error)) count.missing++;
              return;
            }
            verifyStateBlockInfo(info, hash);
            count.held++;
            if (isConfirmed(info)) count.confirmed++;
          })
          .catch(() => {})
          .finally(() => {
            if (--open === 0 || count.confirmed >= this.quorum) resolve({ ...count });
          });
      }
    });
  }

  /**
   * Sends one signed block to every node. "accepted" means `quorum` nodes confirm it.
   * "rejected" means either that a quorum refused it and at most the other nodes claim to have
   * it, or that a node refused it, a quorum does not know it and nobody has it (for when the
   * other nodes are down or do not take blocks). Anything else is "unknown".
   */
  public async broadcast(
    block: SignedStateBlock,
    hash: string,
    subtype: "send" | "receive"
  ): Promise<{ outcome: BroadcastOutcome; error: string }> {
    let refusals = 0;
    let taken = 0;
    let error = "no RPC node answered";
    await new Promise<void>((resolve) => {
      let open = this.urls.length;
      for (const url of this.urls) {
        this.call(url, { action: "process", json_block: "true", subtype, block })
          .then(
            (reply) => {
              if (typeof reply.hash === "string" && reply.hash.toUpperCase() === hash) {
                taken++;
                return;
              }
              const text = typeof reply.error === "string" ? reply.error : "unexpected process reply";
              if (/^old block/i.test(text)) taken++;
              else error = text;
              if (typeof reply.error === "string" && isDefiniteRejection(text)) refusals++;
            },
            (err) => {
              error = message(err);
            }
          )
          .finally(() => {
            if (--open === 0 || taken >= this.quorum) resolve();
          });
      }
    });
    let seen = await this.holders(hash);
    const isRejected = () =>
      (refusals >= this.quorum && seen.held <= this.urls.length - this.quorum) ||
      (refusals > 0 && seen.held === 0 && seen.missing >= this.quorum);
    for (let i = 0; i < CONFIRM_POLLS && seen.held > 0 && !isRejected() && seen.confirmed < this.quorum; i++) {
      await new Promise((resolve) => setTimeout(resolve, this.confirmPollMs));
      seen = await this.holders(hash);
    }
    if (seen.confirmed >= this.quorum) return { outcome: "accepted", error: "" };
    if (seen.held > 0) error = `only ${seen.confirmed} of ${this.quorum} needed nodes confirm it (${error})`;
    return { outcome: isRejected() ? "rejected" : "unknown", error };
  }

  private async readReceivables(url: string, address: string, count: number): Promise<string[]> {
    const data = await this.call(url, {
      action: "receivable",
      account: address,
      count,
      source: "true",
      include_only_confirmed: "true",
    });
    if (typeof data.error === "string") {
      // Some nodes answer this for an address that has never been used.
      if (NOT_FOUND_RE.test(data.error)) return [];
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
    return [...new Set((hashes as string[]).slice(0, count).map((h) => h.toUpperCase()))];
  }

  /**
   * All listed receivable blocks with the number of nodes that list each. Needs answers from
   * `quorum` nodes. It returns before the others answer only when the lists agree, and never
   * with `waitForAll`, so one node that hides a payment cannot hide it from us.
   */
  public listReceivable(address: string, count: number, waitForAll: boolean): Promise<Map<string, number>> {
    return new Promise((resolve, reject) => {
      const votes = new Map<string, number>();
      let answers = 0;
      let open = this.urls.length;
      let lastError: unknown;
      for (const url of this.urls) {
        this.readReceivables(url, address, count)
          .then(
            (hashes) => {
              answers++;
              for (const h of hashes) votes.set(h, (votes.get(h) ?? 0) + 1);
            },
            (err) => {
              lastError = err;
            }
          )
          .finally(() => {
            open--;
            const agree = [...votes.values()].every((n) => n >= this.quorum);
            if (answers >= this.quorum && (open === 0 || (agree && !waitForAll))) {
              resolve(new Map(votes));
            } else if (open === 0) {
              reject(
                new Error(
                  `Only ${answers} of ${this.quorum} needed RPC nodes list incoming payments (${message(lastError)})`
                )
              );
            }
          });
      }
    });
  }

  /**
   * Amount of an incoming payment that `quorum` nodes confirm. The recipient and amount come
   * from hash-verified blocks. "invalid" is something that can never be a payment to
   * `publicKey`; null means that too few nodes confirm it for now.
   */
  public async verifyPayment(hash: string, publicKey: string): Promise<bigint | "invalid" | null> {
    let legacy = 0;
    let disproved = false;
    try {
      return await this.agreed<bigint>(
        `payment ${hash}`,
        async (url) => {
          let block: VerifiedStateBlock;
          const info = await this.blockInfo(url, hash);
          try {
            block = verifyStateBlockInfo(info, hash);
          } catch (err) {
            // A pre-2018 send block, which cannot be verified
            if (err instanceof LegacyBlockError) legacy++;
            throw err;
          }
          // Proven by the block's own hash, so one node's answer is enough.
          disproved ||= block.link !== publicKey || block.previous === ZERO_HASH;
          if (disproved) throw new Error("not a payment to this address");
          if (!isConfirmed(info)) throw new Error("not confirmed yet");
          try {
            const prev = await this.getBlock(block.previous, undefined, url);
            disproved ||= prev.accountKey !== block.accountKey || prev.balanceRaw <= block.balanceRaw;
            if (disproved) throw new Error("not a payment");
            return prev.balanceRaw - block.balanceRaw;
          } catch (err) {
            // The sender's previous block predates state blocks, so the amount cannot be derived
            // and the nodes must agree on it. A wrong amount cannot lose funds: our receive block
            // never lowers the balance, and the network refuses any amount but the real one.
            if (
              err instanceof LegacyBlockError &&
              info.subtype === "send" &&
              typeof info.amount === "string" &&
              /^[1-9]\d{0,38}$/.test(info.amount)
            ) {
              return BigInt(info.amount);
            }
            throw err;
          }
        },
        String
      );
    } catch {
      return disproved || legacy >= this.quorum ? "invalid" : null;
    }
  }

  /**
   * Unix time by which `quorum` nodes had seen the block, so that one node with a false clock
   * cannot move it; null when too few nodes give a time. Waits for every node.
   */
  public async seenAt(hash: string): Promise<number | null> {
    const times = await Promise.all(
      this.urls.map(async (url) => {
        try {
          const info = await this.blockInfo(url, hash);
          verifyStateBlockInfo(info, hash);
          return Number(info.local_timestamp);
        } catch {
          return 0;
        }
      })
    );
    const valid = times.filter((t) => Number.isSafeInteger(t) && t > 0).sort((a, b) => a - b);
    return valid[this.quorum - 1] ?? null;
  }

  /**
   * Whether an address was used before. A node that says so must prove it, with a block that
   * our key or an epoch signed or with a payment that a quorum confirms; otherwise one node
   * could block every new address. Throws when no node says that it is unused either.
   */
  public isAddressUsed(address: string, publicKey: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
      let unused = 0;
      let open = this.urls.length;
      let lastError: unknown;
      const read = async (url: string): Promise<boolean> => {
        if (await this.readFrontier(url, address, false)) return true;
        const listed = await this.readReceivables(url, address, 5);
        if (listed.length === 0) return false;
        for (const hash of listed) {
          if (typeof (await this.verifyPayment(hash, publicKey)) === "bigint") return true;
        }
        throw new Error("a node lists payments to it that the others do not confirm");
      };
      for (const url of this.urls) {
        read(url)
          .then(
            (used) => {
              if (used) resolve(true);
              else if (++unused >= this.quorum) resolve(false);
            },
            (err) => {
              lastError = err;
            }
          )
          .finally(() => {
            if (--open > 0) return;
            if (unused > 0) resolve(false);
            else reject(lastError);
          });
      }
    });
  }

  /**
   * Where a block of ours stands in the chain that a quorum confirms: "included", "shut out" by
   * another block on the same previous one, or "open" when it can still be added.
   */
  public async placeInChain(
    address: string,
    hash: string,
    previous: string
  ): Promise<"included" | "shut out" | "open"> {
    let block = await this.getFrontier(address);
    for (let i = 0; block && i < 100; i++) {
      if (block.hash === hash) return "included";
      if (block.hash === previous) return "open";
      if (block.previous === previous) return "shut out";
      if (block.previous === ZERO_HASH) return "open";
      block = await this.getBlock(block.previous);
    }
    return "open";
  }
}
