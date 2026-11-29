import crypto from "node:crypto";

const SANDBOX_BASE = "https://bpay-test.binanceapi.com";
const PROD_BASE = "https://bpay.binanceapi.com";

export const sandbox = String(process.env.BINANCE_PAY_SANDBOX || "true").toLowerCase() !== "false";

export const config = {
  sandbox,
  baseUrl: process.env.BINANCE_PAY_BASE_URL || (sandbox ? SANDBOX_BASE : PROD_BASE),
  merchantId: process.env.BINANCE_MERCHANT_ID || "",
  apiKey: process.env.BINANCE_API_KEY || "",
  apiSecret: process.env.BINANCE_API_SECRET || "",
};

export const payConfigured = Boolean(config.merchantId && config.apiKey && config.apiSecret);

export function assertPayConfigured() {
  if (!payConfigured) throw new Error("pay_not_configured");
}

function headers(body) {
  const timestamp = Date.now().toString();
  const nonce = crypto.randomBytes(16).toString("hex");
  const payload = `${timestamp}\n${nonce}\n${body}`;
  const signature = crypto.createHmac("sha256", config.apiSecret).update(payload).digest("hex");
  return {
    "Content-Type": "application/json",
    "BinancePay-Timestamp": timestamp,
    "BinancePay-Nonce": nonce,
    "BinancePay-Certificate": config.apiKey,
    "BinancePay-Signature": signature,
  };
}

async function call(pathname, { method = "GET", body } = {}) {
  assertPayConfigured();
  const url = `${config.baseUrl}${pathname}`;
  const res = await fetch(url, {
    method,
    headers: headers(body ? JSON.stringify(body) : ""),
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const detail = json?.data?.error || json?.error || json?.message || text.slice(0, 200);
    throw new Error(`binance ${res.status}: ${detail}`);
  }
  return json?.data ?? json;
}

export async function createOrder({ merchantTradeNo, amount, currency, uid }) {
  const data = await call("/binancepay/orders", {
    method: "POST",
    body: {
      env: sandbox ? 1 : 0,
      merchantId: Number(config.merchantId),
      merchantTradeNo,
      orderAmount: Number(amount),
      currency,
      goods: {
        goodsType: "01",
        goodsName: "OpenBooks Premium 30 dias",
        goodsDetail: `Suscripcion premium de 30 dias para ${uid}`,
      },
      tradeType: "WEB",
    },
  });
  return {
    orderId: data?.orderId || merchantTradeNo,
    merchantTradeNo,
    deeplink: data?.deeplink || null,
    qrcodeLink: data?.qrcodeLink || null,
    checkoutUrl: data?.checkoutUrl || null,
    status: normalizeStatus(data?.status),
  };
}

export async function getOrder(merchantTradeNo) {
  const data = await call(`/binancepay/orders/${encodeURIComponent(merchantTradeNo)}`);
  return {
    orderId: data?.orderId || merchantTradeNo,
    merchantTradeNo: data?.merchantTradeNo || merchantTradeNo,
    status: normalizeStatus(data?.status),
    amount: data?.orderAmount ?? null,
    currency: data?.currency || null,
    paidAt: data?.paidAt || null,
  };
}

export function normalizeStatus(status) {
  const s = String(status || "").toUpperCase();
  if (s === "PAID") return "PAID";
  if (s === "CANCELLED" || s === "CANCELED" || s === "CLOSED" || s === "EXPIRED") return "CLOSED";
  if (s === "ERROR") return "ERROR";
  return "PENDING";
}