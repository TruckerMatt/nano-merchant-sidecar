import { createMerchantSidecar } from "./server";

const VERSION = "0.1.0";
const DEFAULT_RPC_URL =
  "https://rainstorm.city/api,https://app.natrium.io/api,https://rpc.nano.to";

function printHelp(): void {
  console.log(`
nano-merchant-sidecar v${VERSION} — HD-Invoice, Auto-Receive & Cold-Sweep Sidecar for Nano

REQUIRED ENV VARS (immediately scrubbed from process.env on startup):
  NANO_MERCHANT_SEED       64-hex legacy seed or 128-hex BIP39 seed for HD invoices
  NANO_SIDECAR_API_KEY     Admin Bearer API key (min 16 chars)
  NANO_WEBHOOK_SECRET      Required when --webhook-url is set

OPTIONS:
  --sweep-to <nano_addr>        Cold storage address for automatic sweeping
  --rpc-url <urls>              Comma-separated Nano RPC URL(s)
  --work-url <url>              Optional PoW work_generate URL
  --ws-url <url>                Optional live Nano WebSocket URL (e.g. wss://ws.nano.to)
  --webhook-url <url>           Signed webhook endpoint URL
  --allow-localhost-webhooks    Permit loopback webhook URLs (still blocks 169.254/LAN)
  --state-file <path>           Atomic 0600 JSON state file (required)
  --ephemeral                   Run without a state file; a restart forgets everything (demos only)
  --rpc-quorum <n>              RPC nodes that must confirm a payment (default: 2, or 1 with one URL)
  --archive-after-days <n>      Move closed invoices older than this to <state-file>.archive.jsonl
  --poll-interval <ms>          Reconciliation interval in ms (default: 5000)
  --dev-pow                     Fallback to local dev PoW (for nano-devnet)
  --port <n>                    Listen port (default: 4030)
  --host <addr>                 Listen host (default: 127.0.0.1)
  --public-url <url>            Public base URL for hosted checkoutUrl links
  --cors <origin>               Explicit CORS origin
  -v, --version                 Show version
  -h, --help                    Show this help
`);
}

function parseFlag(argv: string[], i: number): { key: string; val: string; nextIdx: number } {
  const raw = argv[i];
  const eq = raw.indexOf("=");
  if (eq >= 0) {
    const key = raw.slice(0, eq);
    const val = raw.slice(eq + 1);
    if (!val) throw new Error(`Missing value for ${key}`);
    return { key, val, nextIdx: i };
  }
  const val = argv[i + 1];
  if (val === undefined || val === "") throw new Error(`Missing value for ${raw}`);
  return { key: raw, val, nextIdx: i + 1 };
}

async function main() {
  const argv = process.argv.slice(2);
  let sweepTo: string | undefined;
  let rpcUrl = DEFAULT_RPC_URL;
  let workUrl: string | undefined;
  let wsUrl: string | undefined;
  let webhookUrl: string | undefined;
  let allowLocalhostWebhooks = false;
  let stateFile: string | undefined;
  let ephemeral = false;
  let rpcQuorum: number | undefined;
  let archiveAfterDays: number | undefined;
  let pollIntervalMs = 5000;
  let devPow = false;
  let port = 4030;
  let host = "127.0.0.1";
  let publicUrl: string | undefined;
  let corsOrigin: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printHelp();
      return;
    }
    if (arg === "-v" || arg === "--version") {
      console.log(VERSION);
      return;
    }
    if (arg === "--allow-localhost-webhooks") {
      allowLocalhostWebhooks = true;
      continue;
    }
    if (arg === "--ephemeral") {
      ephemeral = true;
      continue;
    }
    if (arg === "--dev-pow") {
      devPow = true;
      continue;
    }
    const { key, val, nextIdx } = parseFlag(argv, i);
    i = nextIdx;
    switch (key) {
      case "--sweep-to":
        sweepTo = val;
        break;
      case "--rpc-url":
        rpcUrl = val;
        break;
      case "--work-url":
        workUrl = val;
        break;
      case "--ws-url":
        wsUrl = val;
        break;
      case "--webhook-url":
        webhookUrl = val;
        break;
      case "--state-file":
        stateFile = val;
        break;
      case "--rpc-quorum": {
        const n = Number(val);
        if (!Number.isInteger(n) || n < 1) throw new Error("--rpc-quorum must be >= 1");
        rpcQuorum = n;
        break;
      }
      case "--archive-after-days": {
        const n = Number(val);
        if (!Number.isFinite(n) || n <= 0) throw new Error("--archive-after-days must be > 0");
        archiveAfterDays = n;
        break;
      }
      case "--poll-interval": {
        const n = Number(val);
        if (!Number.isFinite(n) || n < 0) throw new Error("--poll-interval must be >= 0");
        pollIntervalMs = Math.floor(n);
        break;
      }
      case "--port": {
        const n = Number(val);
        if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error("--port must be 0..65535");
        port = n;
        break;
      }
      case "--host":
        host = val;
        break;
      case "--public-url":
        publicUrl = val;
        break;
      case "--cors":
        corsOrigin = val;
        break;
      default:
        throw new Error(`Unknown option: ${key}`);
    }
  }

  const seed = process.env.NANO_MERCHANT_SEED;
  const apiKey = process.env.NANO_SIDECAR_API_KEY;
  const webhookSecret = process.env.NANO_WEBHOOK_SECRET;
  delete process.env.NANO_MERCHANT_SEED;
  delete process.env.NANO_SIDECAR_API_KEY;
  delete process.env.NANO_WEBHOOK_SECRET;

  if (!stateFile && !ephemeral) {
    throw new Error(
      "--state-file is required: without it a restart reuses deposit addresses and forgets payments. Use --ephemeral only for demos."
    );
  }
  if (!seed) throw new Error("Missing NANO_MERCHANT_SEED environment variable");
  if (!apiKey) throw new Error("Missing NANO_SIDECAR_API_KEY environment variable");

  const sidecar = await createMerchantSidecar({
    seed,
    apiKey,
    sweepTo,
    rpcUrl,
    workUrl,
    wsUrl,
    webhookUrl,
    webhookSecret,
    allowLocalhostWebhooks,
    stateFile,
    ephemeral,
    rpcQuorum,
    archiveAfterDays,
    pollIntervalMs,
    devPow,
    port,
    host,
    publicUrl,
    corsOrigin,
    onStateFileLost: () => process.exit(1),
  });

  console.log(`[nano-merchant-sidecar] Listening on ${sidecar.url}`);
  console.log(`[nano-merchant-sidecar] Seed fingerprint: ${sidecar.wallet.seedFingerprint}`);
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
    console.warn(
      `[nano-merchant-sidecar] Warning: bound to non-loopback host "${host}" over HTTP — terminate TLS in a reverse proxy so Bearer API keys are not sent in plaintext.`
    );
  }
  if (sweepTo) console.log(`[nano-merchant-sidecar] Auto-sweep enabled -> ${sweepTo}`);
  if (!stateFile) {
    console.warn("[nano-merchant-sidecar] Warning: --ephemeral keeps no state; a restart forgets every invoice.");
  }

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await sidecar.close();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error(`[nano-merchant-sidecar] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
