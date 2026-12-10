import crypto from "crypto";
import type { IncomingMessage, ServerResponse } from "http";

interface RazorpayOrderResponse {
  id: string;
  amount: number;
  currency: string;
  receipt?: string;
  status?: string;
}

function getRazorpayKeys() {
  const keyId = (process.env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || "").trim();
  return { keyId, keySecret };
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

export async function handleCreateRazorpayOrder(
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> {
  const urlPath = (req.url || "").split("?")[0];
  if (req.method !== "POST" || urlPath !== "/api/create-order") {
    return false;
  }

  const { keyId, keySecret } = getRazorpayKeys();
  if (!keyId || !keySecret) {
    sendJson(res, 401, { error: "Razorpay API credentials are not configured" });
    return true;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: "Invalid request JSON body" });
    return true;
  }

  const amount = Number(body.amount);
  const currency = typeof body.currency === "string" && body.currency.trim()
    ? body.currency.trim().toUpperCase()
    : "INR";
  const receipt = typeof body.receipt === "string" && body.receipt.trim()
    ? body.receipt.trim()
    : `rcpt_${Date.now()}`;

  if (!Number.isFinite(amount) || amount < 100) {
    sendJson(res, 400, { error: "Amount must be at least 100 paise" });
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
        amount: Math.round(amount),
        currency,
        receipt,
      }),
    });

    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;

    if (response.status === 401) {
      sendJson(res, 401, { error: "Razorpay authentication failed" });
      return true;
    }

    if (!response.ok) {
      sendJson(res, 500, {
        error: "Failed to create Razorpay order",
        details: data.error || null,
      });
      return true;
    }

    const order = data as unknown as RazorpayOrderResponse;
    sendJson(res, 200, {
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: keyId,
    });
    return true;
  } catch {
    sendJson(res, 500, { error: "Error communicating with Razorpay Orders API" });
    return true;
  }
}

export async function handleVerifyRazorpayPayment(
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> {
  const urlPath = (req.url || "").split("?")[0];
  if (req.method !== "POST" || urlPath !== "/api/verify-payment") {
    return false;
  }

  const { keySecret } = getRazorpayKeys();
  if (!keySecret) {
    sendJson(res, 401, { error: "Razorpay secret key is not configured" });
    return true;
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { error: "Invalid request JSON body" });
    return true;
  }

  const razorpayOrderId = String(body.razorpay_order_id || "").trim();
  const razorpayPaymentId = String(body.razorpay_payment_id || "").trim();
  const razorpaySignature = String(body.razorpay_signature || "").trim();

  if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    sendJson(res, 400, {
      verified: false,
      error: "Missing required fields: razorpay_order_id, razorpay_payment_id, razorpay_signature",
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
      error: "Invalid Razorpay payment signature",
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
