import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { IncomingMessage, ServerResponse } from "http";

interface GatewayOrderResponse {
  id: string;
  amount: number;
  currency: string;
  receipt?: string;
  status?: string;
}

const DEFAULT_KEY_ID = "rzp_test_UADDTwLM4tf7pR";
const DEFAULT_KEY_SECRET = "K9qrkJMWJ5kAbvRcRxKlj5Q2";
const DEFAULT_USD_TO_INR = 85;
const FX_STORE_FILE = path.join(process.cwd(), ".fx-rate.json");

function getGatewayKeys() {
  const keyId = (process.env.RAZORPAY_KEY_ID || DEFAULT_KEY_ID).trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || DEFAULT_KEY_SECRET).trim();
  return { keyId, keySecret };
}

export function getUsdToInrRate(): number {
  try {
    if (fs.existsSync(FX_STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(FX_STORE_FILE, "utf8")) as { usdToInr?: number };
      const rate = Number(parsed.usdToInr);
      if (Number.isFinite(rate) && rate > 0) {
        return Number(rate.toFixed(4));
      }
    }
  } catch {
    // ignore read error and fall back to default
  }
  return DEFAULT_USD_TO_INR;
}

export function setUsdToInrRate(nextRate: number): number {
  const clean = Number(Number(nextRate).toFixed(4));
  try {
    fs.writeFileSync(FX_STORE_FILE, JSON.stringify({ usdToInr: clean, updatedAt: new Date().toISOString() }, null, 2), "utf8");
  } catch {
    // ignore write error in read-only environments
  }
  return clean;
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
      if (raw.length > 1_000_000) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

export async function handleFxRateRoute(
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> {
  const urlPath = (req.url || "").split("?")[0];
  if (urlPath !== "/api/fx-rate") {
    return false;
  }

  if (req.method === "GET") {
    sendJson(res, 200, { usdToInr: getUsdToInrRate(), otherChargePercent: 2.5 });
    return true;
  }

  if (req.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      sendJson(res, 400, { error: "Invalid request payload" });
      return true;
    }

    const rate = Number(body.usdToInr);
    if (!Number.isFinite(rate) || rate <= 0 || rate > 10000) {
      sendJson(res, 400, { error: "Enter a valid 1$ = Rs. exchange rate greater than 0" });
      return true;
    }

    const savedRate = setUsdToInrRate(rate);
    sendJson(res, 200, { usdToInr: savedRate, otherChargePercent: 2.5 });
    return true;
  }

  return false;
}

export async function handleCreateCheckoutOrder(
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> {
  const urlPath = (req.url || "").split("?")[0];
  if (req.method !== "POST" || urlPath !== "/api/create-order") {
    return false;
  }

  const { keyId, keySecret } = getGatewayKeys();
  if (!keyId || !keySecret) {
    sendJson(res, 401, { error: "Payment credentials are missing" });
    return true;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: "Invalid request payload" });
    return true;
  }

  const amountPaise = Number(body.amount);
  const currency =
    typeof body.currency === "string" && body.currency.trim()
      ? body.currency.trim().toUpperCase()
      : "INR";
  const receipt =
    typeof body.receipt === "string" && body.receipt.trim()
      ? body.receipt.trim()
      : `rcpt_${Date.now()}`;

  if (!Number.isFinite(amountPaise) || amountPaise < 100) {
    sendJson(res, 400, { error: "Minimum payable amount is Rs. 1.00 (100 paise)" });
    return true;
  }

  try {
    const authHeader = "Basic " + Buffer.from(`${keyId}:${keySecret}`).toString("base64");
    const response = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: Math.round(amountPaise),
        currency,
        receipt,
      }),
    });

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;

    if (response.status === 401) {
      sendJson(res, 401, { error: "Payment gateway authentication rejected keys" });
      return true;
    }

    if (!response.ok) {
      sendJson(res, 500, { error: "Unable to create payment order" });
      return true;
    }

    const order = data as unknown as GatewayOrderResponse;
    sendJson(res, 200, {
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: keyId,
      usdToInr: getUsdToInrRate(),
    });
    return true;
  } catch {
    sendJson(res, 500, { error: "Payment service unavailable" });
    return true;
  }
}

export async function handleVerifyCheckoutPayment(
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> {
  const urlPath = (req.url || "").split("?")[0];
  if (req.method !== "POST" || urlPath !== "/api/verify-payment") {
    return false;
  }

  const { keySecret } = getGatewayKeys();
  if (!keySecret) {
    sendJson(res, 401, { error: "Verification key is missing" });
    return true;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: "Invalid request payload" });
    return true;
  }

  const razorpayOrderId = String(body.razorpay_order_id || "").trim();
  const razorpayPaymentId = String(body.razorpay_payment_id || "").trim();
  const razorpaySignature = String(body.razorpay_signature || "").trim();

  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    sendJson(res, 400, {
      verified: false,
      error: "Missing payment verification fields",
    });
    return true;
  }

  const expectedSignature = crypto
    .createHmac("sha256", keySecret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest("hex");

  const expectedBuf = Buffer.from(expectedSignature, "utf8");
  const actualBuf = Buffer.from(razorpaySignature, "utf8");

  const isMatch =
    expectedBuf.length === actualBuf.length &&
    crypto.timingSafeEqual(expectedBuf, actualBuf);

  if (!isMatch) {
    sendJson(res, 400, {
      verified: false,
      error: "Payment signature verification failed",
    });
    return true;
  }

  sendJson(res, 200, {
    verified: true,
    order_id: razorpayOrderId,
    payment_id: razorpayPaymentId,
  });
  return true;
}
