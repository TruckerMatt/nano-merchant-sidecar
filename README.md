# nano-merchant-sidecar

**Lightweight HD-Invoice, Auto-Receive, Cold-Sweep & Signed-Webhook Merchant Sidecar for Nano (XNO).**

Accept exact, clean round amounts (e.g., `0.005 XNO`, never `0.005037 XNO`) across **unlimited concurrent invoices** with zero BTCPay Docker overhead, automatic `open`/`receive` pocketing, instant sweeping to cold storage, a hosted checkout page, and Stripe-style HMAC-signed webhooks.

## Why It Exists

- **No decimal-offset collisions:** Every invoice gets a deterministic **HD sub-address** (`m/44'/165'/index'` for BIP39 seeds, or legacy index derivation).
- **Works with every Nano wallet:** Clean amounts work identically in Natrium, Nautilus, Nault, Cake Wallet, and WebNano.
- **Zero manual pending-block handling:** Watches invoices via live WebSocket + reconciliation polling, gets PoW from your RPC or work server and checks it locally, signs real Ed25519 `open`/`receive` blocks, and auto-sweeps settled funds to your cold address. (The sidecar itself only computes the light nano-devnet PoW, with `--dev-pow`.)
- **The RPC node is not trusted with your funds:** Before signing, the sidecar takes the account's last block as `--rpc-quorum` nodes confirm it, checks its hash and signature, and uses only that block's balance. Payment amounts come from hash-verified blocks too.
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

`--state-file` is required. Losing it means losing the list of invoices and which addresses were handed out, so back it up. `--ephemeral` runs without one, for demos only.

*(Secrets are immediately deleted from `process.env` on startup and never written to disk or API responses.)*

## REST API

All `/api/*` admin endpoints require `Authorization: Bearer <NANO_SIDECAR_API_KEY>` (constant-time SHA-256 verification).

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/invoices` | Admin | Create invoice (`{ amountXno, ttlSeconds?, orderId?, metadata? }`); `503` if no RPC node can confirm that the address is unused |
| `GET` | `/api/invoices` | Admin | List invoices (`?status=`, `?limit=`) |
| `GET` | `/api/invoices/:id` | Admin | Inspect single invoice (tx hashes, sweep hash, metadata) |
| `POST` | `/api/invoices/:id/recheck` | Admin | Trigger immediate reconciliation + pocket + sweep |
| `POST` | `/api/invoices/:id/sweep` | Admin | Sweep any balance on an invoice sub-address now, also when only partly paid |
| `GET` | `/api/webhooks/deliveries` | Admin | View recent webhook delivery attempts & status |
| `POST` | `/api/webhooks/deliveries/:id/resend` | Admin | Send a stored delivery again (same delivery ID and body) |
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

Events: `invoice.created`, `invoice.partial` (for each partial payment), `invoice.paid`, `invoice.swept`, `invoice.expired`, `invoice.late_payment`, `invoice.extra_payment`.

**Ship goods only on `invoice.paid`, and once per order.** Go by the event name, not by `status`: `invoice.extra_payment` and `invoice.swept` can also carry `status: "paid"` or arrive for an order that was shipped already.

- `invoice.late_payment`: the full amount is there, but it arrived after the invoice expired.
- `invoice.extra_payment`: money arrived on an invoice that was already paid, swept or expired, and its status did not change. It can be any amount, so never ship goods because of it; compare `receivedXno` with the price and refund or credit it.

Each event is saved in the state file in the same write as the invoice change, and is retried for about 28 hours, also across restarts. After that, use the resend endpoint. This means:

- **The same event can arrive more than once.** Deduplicate on the delivery ID (`id` in the body, `X-Nano-Delivery-Id`), which never changes.
- **Retries can arrive out of order.** The first attempts for an invoice go out in order; compare `sequence` in the body to ignore an older event that arrives late.

## How Payments Are Confirmed

- **RPC quorum:** A payment counts once `--rpc-quorum` different RPC nodes report it as confirmed: 2 by default, or 1 when only one `--rpc-url` is configured. With a single URL you trust that node's word that a payment is confirmed, so run your own node or list several independent ones.
- **Rate limits:** Each open invoice asks every RPC node on every poll. Public nodes often limit requests, so with many open invoices raise `--poll-interval` or run your own nodes.
- **Slow nodes:** A node that lists junk payments and then hangs can delay `invoice.paid` by several minutes. Replace such a node.
- **Closed invoices** (expired, swept, or paid without a sweep address) keep being checked: every minute for a day, then every 10 minutes for a week, hourly for a month, and daily after that. Late money is reported and swept.
- **Late or on time** is decided by when the sidecar, or `--rpc-quorum` nodes, had seen the payment, so a payment made in time still counts if the sidecar was down. A node that was set up or synchronised later reports a later time.
- **Hidden payments:** The lists of all nodes are merged, and before an invoice expires every node is asked. Pocketing waits until the quorum lists the payment.
- **Our own blocks** count as pocketed or swept only once `--rpc-quorum` nodes confirm them. A signed block and its hash are saved before broadcast, and only that same block is sent again until its fate is known. It is replaced only when another confirmed block took its place, or when the nodes refused it and do not have it. The replacement cannot pay twice: two blocks on the same previous one exclude each other, and a payment can be received only once.
- **One of three nodes** may lie or be down without faking, hiding, stranding or duplicating money. It can delay the expiry of an unpaid invoice by up to an hour by listing a payment that nobody else confirms. With two nodes, one that is down stops confirmations and sweeps until it is back; the log says so.
- **Address reuse:** Every new deposit address is checked on the network. A node must prove that an address was used, with a signed block or a confirmed payment. If it was already used (lost or outdated state file), the sidecar skips past the used range. It cannot recognise an address that was handed out before the loss and never paid, so do not rely on this instead of a backup.

## State File

- Only one sidecar may use a state file; a `.lock` file next to it enforces this. A lock is never taken from a running process on the same computer; one from another host expires after 60 seconds without a sign of life. After a crash, the sidecar may refuse to start because another program now has the old process number: make sure that no sidecar is running, then delete the `.lock` file by hand. A sidecar that loses its lock, for example after the host was suspended, writes nothing more and stops (`onStateFileLost` in the API).
- The whole file is rewritten on each change. That is fine for thousands of invoices; for more, use `--archive-after-days <n>` to move old closed invoices to `<state-file>.archive.jsonl`. **Archived addresses are no longer watched for late payments.**
- Mode `0600` protects the file on Linux and macOS. Windows ignores it: put the file in a folder that only the service account can read.

## Upgrading From 0.1.0

- `createMerchantSidecar()` throws without `stateFile` unless `ephemeral: true` is passed, and the CLI needs `--state-file` or `--ephemeral`.
- `sidecar.createInvoice()` now returns a promise.
- Existing state files load unchanged. Blocks that a node falsely claimed to have accepted are recognised and made again. After `invoice.extra_payment` was queued, version 0.1.0 cannot load the file any more.
- Webhook handlers may receive the new event `invoice.extra_payment`.
- A sweep is reported once it is confirmed, usually within a second or two, not when the first node accepts it.
- `https://x` and `https://x/` count as one RPC node.

## Ecosystem Links

- **Nano402 (HTTP 402 / `x402` v2 middleware):** https://github.com/TruckerMatt/nano402
- **@nano402/mcp-gateway (MCP Paywall & Agent Wallet):** https://github.com/TruckerMatt/nano402-mcp-gateway
- **nano-devnet (Local Block-Lattice Simulator):** https://github.com/TruckerMatt/nano-devnet
- **WebNano (Extension, PWA & Android APK):** https://github.com/TruckerMatt/webnano
- **NanoPlace (1000×1000 Feeless Canvas):** https://github.com/TruckerMatt/nano-place

## License

MIT © TruckerMatt
