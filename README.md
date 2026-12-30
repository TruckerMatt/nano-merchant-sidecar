# nano-merchant-sidecar

**Lightweight HD-Invoice, Auto-Receive, Cold-Sweep & Signed-Webhook Merchant Sidecar for Nano (XNO).**

Accept exact, clean round amounts (e.g., `0.005 XNO`, never `0.005037 XNO`) across **unlimited concurrent invoices** with zero BTCPay Docker overhead, automatic `open`/`receive` pocketing, instant sweeping to cold storage, a hosted checkout page, and Stripe-style HMAC-signed webhooks.

## Why It Exists

- **No decimal-offset collisions:** Every invoice gets a deterministic **HD sub-address** (`m/44'/165'/index'` for BIP39 seeds, or legacy index derivation).
- **Works with every Nano wallet:** Clean amounts work identically in Natrium, Nautilus, Nault, Cake Wallet, and WebNano.
- **Zero manual pending-block handling:** Watches open invoices via live WebSocket + reconciliation polling, computes PoW, signs real Ed25519 `open`/`receive` blocks, and auto-sweeps settled funds to your cold address.
- **Non-custodial & tiny:** One lightweight Node.js process with an atomic `0600` JSON state file (no Postgres, no Docker stack, no full node).

## Quickstart

```bash
export NANO_MERCHANT_SEED="<64-hex legacy seed or 128-hex BIP39 seed>"
export NANO_SIDECAR_API_KEY="$(openssl rand -hex 24)"
export NANO_WEBHOOK_SECRET="$(openssl rand -hex 24)"

npx nano-merchant-sidecar \
  --sweep-to nano_1yourcoldstorageaddress... \
  --ws-url wss://ws.nano.to \
  --webhook-url https://shop.example.com/webhooks/nano \
  --state-file ./merchant-state.json \
  --port 4030
```

*(Secrets are immediately deleted from `process.env` on startup and never written to disk or API responses.)*

## REST API

All `/api/*` admin endpoints require `Authorization: Bearer <NANO_SIDECAR_API_KEY>` (constant-time SHA-256 verification).

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/invoices` | Admin | Create invoice (`{ amountXno, ttlSeconds?, orderId?, metadata? }`) |
| `GET` | `/api/invoices` | Admin | List invoices (`?status=`, `?limit=`) |
| `GET` | `/api/invoices/:id` | Admin | Inspect single invoice (tx hashes, sweep hash, metadata) |
| `POST` | `/api/invoices/:id/recheck` | Admin | Trigger immediate reconciliation + pocket + sweep |
| `POST` | `/api/invoices/:id/sweep` | Admin | Manually sweep any balance on an invoice sub-address |
| `GET` | `/api/webhooks/deliveries` | Admin | View recent webhook delivery attempts & status |
| `GET` | `/checkout/:id` | Public | Hosted dark-mode checkout page (QR + `nano:` + WebNano) |
| `GET` | `/api/public/invoices/:id` | Public | Safe public invoice status & remaining amount |
| `GET` | `/api/public/invoices/:id/qr` | Public | Sandboxed SVG QR code for the invoice `nano:` URI |
| `GET` | `/health` | Public | Health check & active invoice count |

## Verifying Signed Webhooks

Every webhook includes `X-Nano-Signature: t=<unix>,v1=<hmac_sha256_hex>`, `X-Nano-Event`, and `X-Nano-Delivery-Id`:

```ts
import { verifyWebhookSignature } from "nano-merchant-sidecar";

const ok = verifyWebhookSignature(
  rawBodyString,
  req.headers["x-nano-signature"],
  process.env.NANO_WEBHOOK_SECRET,
  { toleranceSeconds: 300 }
);
```

Events: `invoice.created`, `invoice.partial`, `invoice.paid`, `invoice.swept`, `invoice.expired`, `invoice.late_payment`.

## Ecosystem Links

- **Nano402 (HTTP 402 / `x402` v2 middleware):** https://github.com/TruckerMatt/nano402
- **@nano402/mcp-gateway (MCP Paywall & Agent Wallet):** https://github.com/TruckerMatt/nano402-mcp-gateway
- **nano-devnet (Local Block-Lattice Simulator):** https://github.com/TruckerMatt/nano-devnet
- **WebNano (Extension, PWA & Android APK):** https://github.com/TruckerMatt/webnano
- **NanoPlace (1000×1000 Feeless Canvas):** https://github.com/TruckerMatt/nano-place

## License

MIT © TruckerMatt
