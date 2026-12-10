import crypto from "crypto";
import fs from "fs";
import path from "path";
import type { IncomingMessage, ServerResponse } from "http";

export type CouponDiscountKind = "OFF_PERCENT" | "OFF_FLAT" | "BONUS_BP";

export interface PromoCoupon {
  code: string;
  kind: CouponDiscountKind;
  value: number;
  scope: string;
}

interface GatewayOrderResponse {
  id: string;
  amount: number;
  currency: string;
  receipt?: string;
  status?: string;
}

const DEFAULT_USD_TO_INR = 92;
const OTHER_CHARGE_PCT = 2.5;
const CONFIG_STORE_FILE = path.join(process.cwd(), ".bp-commerce-config.json");

interface CommerceStore {
  usdToInr: number;
  coupons: PromoCoupon[];
}

function getGatewayKeys() {
  const keyId = (process.env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || "").trim();
  return { keyId, keySecret };
}

function loadStore(): CommerceStore {
  const fallback: CommerceStore = {
    usdToInr: DEFAULT_USD_TO_INR,
    coupons: [
      { code: "SAVE10", kind: "OFF_PERCENT", value: 10, scope: "ALL" },
      { code: "FLAT500", kind: "OFF_FLAT", value: 500, scope: "ALL" },
      { code: "BOOST25", kind: "BONUS_BP", value: 25, scope: "WALLET" },
    ],
  };
  try {
    if (fs.existsSync(CONFIG_STORE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_STORE_FILE, "utf8")) as Partial<CommerceStore>;
      const rate = Number(raw.usdToInr);
      const coupons = Array.isArray(raw.coupons) ? raw.coupons : fallback.coupons;
      return {
        usdToInr: Number.isFinite(rate) && rate > 0 ? Number(rate.toFixed(4)) : fallback.usdToInr,
        coupons,
      };
    }
  } catch {
    // ignore read error
  }
  return fallback;
}

function saveStore(store: CommerceStore): void {
  try {
    fs.writeFileSync(CONFIG_STORE_FILE, JSON.stringify(store, null, 2), "utf8");
  } catch {
    // ignore write error
  }
}

export function getUsdToInrRate(): number {
  return loadStore().usdToInr;
}

export function setUsdToInrRate(nextRate: number): number {
  const store = loadStore();
  store.usdToInr = Number(Number(nextRate).toFixed(4));
  saveStore(store);
  return store.usdToInr;
}

export function listCoupons(): PromoCoupon[] {
  return loadStore().coupons;
}

export function upsertCoupon(coupon: PromoCoupon): PromoCoupon[] {
  const store = loadStore();
  const normalizedCode = coupon.code.trim().toUpperCase();
  const entry: PromoCoupon = {
    code: normalizedCode,
    kind: coupon.kind,
    value: Number(coupon.value),
    scope: (coupon.scope || "ALL").trim().toUpperCase(),
  };
  const idx = store.coupons.findIndex((c) => c.code === normalizedCode);
  if (idx >= 0) store.coupons[idx] = entry;
  else store.coupons.unshift(entry);
  saveStore(store);
  return store.coupons;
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
    sendJson(res, 200, {
      usdToInr: getUsdToInrRate(),
      otherChargePercent: OTHER_CHARGE_PCT,
    });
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
    sendJson(res, 200, {
      usdToInr: savedRate,
      otherChargePercent: OTHER_CHARGE_PCT,
    });
    return true;
  }

  return false;
}

export async function handleCouponsRoute(
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> {
  const urlPath = (req.url || "").split("?")[0];
  if (urlPath !== "/api/coupons") {
    return false;
  }

  if (req.method === "GET") {
    sendJson(res, 200, { coupons: listCoupons() });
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

    const code = String(body.code || "").trim().toUpperCase();
    const kind = String(body.kind || "").trim().toUpperCase() as CouponDiscountKind;
    const value = Number(body.value);
    const scope = String(body.scope || "ALL").trim().toUpperCase();

    if (!code || code.length < 2) {
      sendJson(res, 400, { error: "Coupon code is required" });
      return true;
    }
    if (kind !== "OFF_PERCENT" && kind !== "OFF_FLAT" && kind !== "BONUS_BP") {
      sendJson(res, 400, { error: "Invalid coupon type (use OFF_PERCENT, OFF_FLAT, or BONUS_BP)" });
      return true;
    }
    if (!Number.isFinite(value) || value <= 0) {
      sendJson(res, 400, { error: "Coupon value must be greater than 0" });
      return true;
    }
    if (kind === "OFF_PERCENT" && value > 95) {
      sendJson(res, 400, { error: "Percentage discount cannot exceed 95%" });
      return true;
    }

    const coupons = upsertCoupon({ code, kind, value, scope });
    sendJson(res, 200, { coupons });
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
      // BP_RZP_401_DIAG
      console.error("[RZP_401]", { keyIdPrefix: keyId.slice(0, 12), keyIdLen: keyId.length, secretLen: keySecret.length, rzpMsg: ((data as { error?: { description?: string } } | null)?.error?.description) || null });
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
