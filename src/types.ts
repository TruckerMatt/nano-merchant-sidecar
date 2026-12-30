import { tools } from "./nano-web";

export const RAW_PER_XNO = 10n ** 30n;
const XNO_DECIMAL_RE = /^\d{1,12}(?:\.\d{1,30})?$/;
export const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
export const HEX_128_RE = /^[0-9a-fA-F]{128}$/;
export const HEX_16_RE = /^[0-9a-fA-F]{16}$/;
export const UINT_RE = /^\d+$/;

export function xnoToRaw(xno: string): bigint {
  const trimmed = xno.trim();
  if (!XNO_DECIMAL_RE.test(trimmed)) {
    throw new Error(`Invalid XNO decimal amount: "${xno}"`);
  }
  const [whole, frac = ""] = trimmed.split(".");
  return BigInt(whole) * RAW_PER_XNO + BigInt(frac.padEnd(30, "0"));
}

export function rawToXno(raw: bigint | string): string {
  const val = typeof raw === "bigint" ? raw : BigInt(raw);
  if (val < 0n) return `-${rawToXno(-val)}`;
  const whole = val / RAW_PER_XNO;
  const frac = (val % RAW_PER_XNO).toString().padStart(30, "0").replace(/0+$/, "");
  return frac.length > 0 ? `${whole}.${frac}` : whole.toString();
}

export function isValidNanoAddress(address: string): boolean {
  return typeof address === "string" && tools.validateAddress(address);
}

export function normalizeNanoAddress(address: string): string {
  if (address.startsWith("xrb_")) {
    return `nano_${address.slice(4)}`;
  }
  return address;
}

export type InvoiceStatus = "pending" | "partial" | "paid" | "swept" | "expired";

export interface InvoiceRecord {
  id: string;
  orderId?: string;
  status: InvoiceStatus;
  latePayment: boolean;
  accountIndex: number;
  depositAddress: string;
  amountRaw: string;
  amountXno: string;
  receivedRaw: string;
  receivedXno: string;
  overpaidRaw: string;
  createdAt: number;
  expiresAt: number;
  paidAt?: number;
  sweptAt?: number;
  txHashes: string[];
  receiveHashes: string[];
  receivedByTx?: Record<string, string>;
  legacyReceivedBaseRaw?: string;
  sweepHash?: string;
  sweepHashes?: string[];
  metadata?: Record<string, string>;
  /** Unix seconds at which the nodes first saw each payment. */
  receivedAtByTx?: Record<string, number>;
  /** Payment (source) hash -> our receive block hash. */
  pocketedByTx?: Record<string, string>;
  /** Signed block saved before broadcast; only this exact block is ever rebroadcast. */
  pendingBlock?: PendingBlockRecord;
  /** Funds were seen that still have to be pocketed or swept. */
  needsSettlement?: boolean;
  /** Number of webhook events queued so far for this invoice. */
  eventSequence?: number;
}

export interface PendingBlockRecord {
  kind: "receive" | "sweep";
  hash: string;
  block: {
    type: "state";
    account: string;
    previous: string;
    representative: string;
    balance: string;
    link: string;
    signature: string;
    work: string;
  };
  /** Payment hash being pocketed (receive only). */
  source?: string;
}

export type WebhookEventType =
  | "invoice.created"
  | "invoice.partial"
  | "invoice.paid"
  | "invoice.swept"
  | "invoice.expired"
  | "invoice.late_payment"
  /** Money for an invoice that was closed or fully paid already; its status stays the same. */
  | "invoice.extra_payment";

export interface WebhookDeliveryRecord {
  id: string;
  invoiceId: string;
  event: WebhookEventType;
  url: string;
  attempts: number;
  status: "pending" | "delivered" | "failed";
  lastHttpStatus?: number;
  lastError?: string;
  createdAt: number;
  deliveredAt?: number;
  /** Exact JSON body; every attempt and every resend sends these same bytes. */
  body?: string;
  /** Unix milliseconds of the next attempt while pending. */
  nextAttemptAt?: number;
}

export interface MerchantSidecarOptions {
  /** 64-hex legacy seed or 128-hex BIP39 seed used to derive HD deposit addresses. */
  seed: string;
  /** Bearer API key required for all admin /api/* endpoints. */
  apiKey: string;
  /** Optional cold-storage Nano address where settled sub-addresses auto-sweep. */
  sweepTo?: string;
  /** Comma-separated Nano RPC URL(s). */
  rpcUrl: string;
  /** Optional PoW work_generate URL(s) (defaults to rpcUrl). */
  workUrl?: string;
  /** Optional live Nano WebSocket URL for instant invoice confirmation detection. */
  wsUrl?: string;
  /** Optional HMAC-signed webhook endpoint URL. */
  webhookUrl?: string;
  /** Secret for X-Nano-Signature HMAC-SHA256 signing (required when webhookUrl is set). */
  webhookSecret?: string;
  /** Allow loopback webhook URLs (still blocks 169.254.169.254 & private LAN). */
  allowLocalhostWebhooks?: boolean;
  /** Custom webhook retry delays in ms (default: about 28 hours of growing delays). */
  webhookRetryDelaysMs?: number[];
  /**
   * Path to atomic 0600 JSON state file (persists HD index, invoices and the webhook outbox).
   * Required unless `ephemeral` is true.
   */
  stateFile?: string;
  /** Keep all state in memory. A restart forgets every invoice: tests and demos only. */
  ephemeral?: boolean;
  /**
   * How many distinct RPC nodes must confirm a payment before it counts
   * (default: 2, or 1 when only one RPC URL is configured).
   */
  rpcQuorum?: number;
  /** Move closed invoices older than this many days to `<stateFile>.archive.jsonl` (default: off). */
  archiveAfterDays?: number;
  /** Pause between looks for the confirmation of a block just sent (default: 500 ms). */
  confirmPollMs?: number;
  /** Epoch link -> public key of its signer. Only needed for networks other than the live one. */
  epochSigners?: Readonly<Record<string, string>>;
  /**
   * Called when another process took over the state file, e.g. after this host was suspended.
   * The sidecar stops itself first, so nothing is signed or saved any more.
   */
  onStateFileLost?: () => void;
  /** Reconciliation poll interval in ms (default: 5000; 0 disables auto polling). */
  pollIntervalMs?: number;
  /** Fall back to local dev PoW (0xfff0000000000000) if work_generate RPC fails. */
  devPow?: boolean;
  /** Bind host (default: 127.0.0.1). */
  host?: string;
  /** Bind port (default: 4030; 0 for ephemeral). */
  port?: number;
  /** Public base URL used in checkoutUrl responses. */
  publicUrl?: string;
  /** Explicit CORS origin for admin/public APIs. */
  corsOrigin?: string;
  /** Custom fetch implementation for testing. */
  fetchImpl?: typeof fetch;
  /** Custom clock (unix seconds) for testing. */
  nowSeconds?: () => number;
}

export interface SerializedSidecarState {
  version: 1;
  nextAccountIndex: number;
  seedFingerprint: string;
  invoices: InvoiceRecord[];
  deliveries: WebhookDeliveryRecord[];
}
