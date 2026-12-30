interface PublicInvoice {
  id: string;
  orderId?: string;
  status: "pending" | "partial" | "paid" | "swept" | "expired";
  latePayment: boolean;
  depositAddress: string;
  amountXno: string;
  amountRaw: string;
  receivedXno: string;
  remainingXno: string;
  remainingRaw: string;
  nanoUri: string;
  expiresAt: number;
}

const WEBNANO_URL = "https://webnano-wallet.betatestermatt.workers.dev";

function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el as T;
}

const statusBadge = getEl<HTMLSpanElement>("status-badge");
const orderLabel = getEl<HTMLParagraphElement>("order-label");
const amountDisplay = getEl<HTMLDivElement>("amount-display");
const amountSub = getEl<HTMLDivElement>("amount-sub");
const paySection = getEl<HTMLDivElement>("pay-section");
const qrImg = getEl<HTMLImageElement>("qr-img");
const depositAddrEl = getEl<HTMLDivElement>("deposit-address");
const copyAddrBtn = getEl<HTMLButtonElement>("copy-addr-btn");
const copyAmtBtn = getEl<HTMLButtonElement>("copy-amt-btn");
const walletLink = getEl<HTMLAnchorElement>("wallet-link");
const webNanoLink = getEl<HTMLAnchorElement>("webnano-link");
const timerText = getEl<HTMLParagraphElement>("timer-text");
const doneSection = getEl<HTMLDivElement>("done-section");
const doneIcon = getEl<HTMLDivElement>("done-icon");
const doneTitle = getEl<HTMLHeadingElement>("done-title");
const doneDesc = getEl<HTMLParagraphElement>("done-desc");
const errorText = getEl<HTMLParagraphElement>("error-text");

const pathParts = window.location.pathname.split("/").filter(Boolean);
const invoiceId = pathParts[pathParts.length - 1] ?? "";
let current: PublicInvoice | null = null;
let pollTimer: number | null = null;
let tickTimer: number | null = null;

function stopTimers(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  if (tickTimer !== null) {
    window.clearInterval(tickTimer);
    tickTimer = null;
  }
}

function updateCountdown(): void {
  if (!current || current.status === "paid" || current.status === "swept" || current.status === "expired") {
    return;
  }
  const left = Math.max(0, current.expiresAt - Math.floor(Date.now() / 1000));
  const m = Math.floor(left / 60);
  const s = String(left % 60).padStart(2, "0");
  timerText.textContent = left > 0 ? `Expires in ${m}:${s}` : "Invoice expired — refreshing…";
}

function renderInvoice(inv: PublicInvoice): void {
  current = inv;
  statusBadge.className = `badge badge-${inv.status}`;
  statusBadge.textContent = inv.status === "swept" ? "Paid" : inv.status;

  if (inv.orderId) {
    orderLabel.textContent = `Order: ${inv.orderId}`;
    orderLabel.hidden = false;
  }

  amountDisplay.textContent =
    inv.status === "partial" ? `${inv.remainingXno} XNO remaining` : `${inv.amountXno} XNO`;
  amountSub.textContent =
    inv.status === "partial"
      ? `Received ${inv.receivedXno} of ${inv.amountXno} XNO`
      : `Exact invoice total: ${inv.amountXno} XNO`;

  if (inv.status === "paid" || inv.status === "swept") {
    stopTimers();
    paySection.hidden = true;
    doneSection.className = "done-box";
    doneSection.hidden = false;
    doneIcon.textContent = "✓";
    doneTitle.textContent = "Payment Confirmed!";
    doneDesc.textContent = `Received ${inv.receivedXno} XNO on the Nano network. You may close this page.`;
    return;
  }

  if (inv.status === "expired") {
    stopTimers();
    paySection.hidden = true;
    doneSection.className = "done-box expired";
    doneSection.hidden = false;
    doneIcon.textContent = "!";
    doneTitle.textContent = inv.latePayment ? "Late Payment Received" : "Invoice Expired";
    doneDesc.textContent = inv.latePayment
      ? `Received ${inv.receivedXno} XNO after expiry. Please contact the merchant.`
      : "This invoice has expired. Request a new invoice to pay.";
    return;
  }

  depositAddrEl.textContent = inv.depositAddress;
  qrImg.src = `/api/public/invoices/${encodeURIComponent(inv.id)}/qr`;
  if (inv.nanoUri.startsWith("nano:")) {
    walletLink.href = inv.nanoUri;
  }
  webNanoLink.href = `${WEBNANO_URL}/?action=pay&to=${encodeURIComponent(inv.depositAddress)}&amountRaw=${encodeURIComponent(inv.remainingRaw)}&memo=${encodeURIComponent(inv.orderId ? `Order ${inv.orderId}` : `Invoice ${inv.id}`)}`;
  updateCountdown();
}

async function fetchInvoice(): Promise<void> {
  try {
    const res = await fetch(`/api/public/invoices/${encodeURIComponent(invoiceId)}`);
    if (!res.ok) {
      errorText.textContent = res.status === 404 ? "Invoice not found." : `HTTP ${res.status}`;
      errorText.hidden = false;
      stopTimers();
      return;
    }
    errorText.hidden = true;
    const inv = (await res.json()) as PublicInvoice;
    renderInvoice(inv);
  } catch {
    errorText.textContent = "Network error — retrying…";
    errorText.hidden = false;
  }
}

copyAddrBtn.addEventListener("click", async () => {
  if (!current) return;
  try {
    await navigator.clipboard.writeText(current.depositAddress);
    copyAddrBtn.textContent = "Copied!";
    window.setTimeout(() => {
      copyAddrBtn.textContent = "Copy Address";
    }, 1500);
  } catch {
    copyAddrBtn.textContent = "Failed";
  }
});

copyAmtBtn.addEventListener("click", async () => {
  if (!current) return;
  try {
    const amt = current.status === "partial" ? current.remainingXno : current.amountXno;
    await navigator.clipboard.writeText(amt);
    copyAmtBtn.textContent = "Copied!";
    window.setTimeout(() => {
      copyAmtBtn.textContent = "Copy Amount";
    }, 1500);
  } catch {
    copyAmtBtn.textContent = "Failed";
  }
});

void fetchInvoice();
pollTimer = window.setInterval(() => void fetchInvoice(), 2500);
tickTimer = window.setInterval(updateCountdown, 1000);
