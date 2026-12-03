import crypto from "node:crypto";
import * as foundation from "./foundation.ts";

export interface OtpEntry {
  email: string;
  code: string;
  expiresAtMs: number;
  attempts: number;
  used: boolean;
}

export interface AuthSessionStore {
  otps: OtpEntry[];
  adminTotpSecret: string;
  verifiedUsers: Record<string, { email: string; verifiedAtMs: number; deviceFingerprint?: string }>;
  adminSessions: Record<string, { adminId: string; totpVerifiedAtMs: number }>;
}

export function createAuthSessionStore(adminTotpSecret: string = "JBSWY3DPEHPK3PXP"): AuthSessionStore {
  return {
    otps: [],
    adminTotpSecret,
    verifiedUsers: {},
    adminSessions: {},
  };
}

function generateTotp(secret: string, windowOffset: number = 0, nowMs: number = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secret.toUpperCase().replace(/[^A-Z2-7]/g, "")) {
    bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  const key = Buffer.from(bytes);
  const counter = Math.floor(nowMs / 30000) + windowOffset;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac("sha1", key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000).toString().padStart(6, "0");
  return code;
}

export function handleAuthAction(
  store: AuthSessionStore,
  payload: Record<string, unknown>,
  nowMs: number = Date.now()
): { ok: boolean; error?: string; codePreview?: string; sessionToken?: string } {
  const step = String(payload.step || "");

  if (step === "request_otp") {
    const email = String(payload.email || "").trim().toLowerCase();
    if (!email || !email.includes("@")) {
      return { ok: false, error: "Valid email is required" };
    }
    const code = String(crypto.randomInt(100000, 999999));
    store.otps.push({
      email,
      code,
      expiresAtMs: nowMs + 5 * 60 * 1000,
      attempts: 0,
      used: false,
    });
    return {
      ok: true,
      codePreview: process.env.NODE_ENV === "production" ? undefined : code,
    };
  }

  if (step === "verify_otp") {
    const email = String(payload.email || "").trim().toLowerCase();
    const code = String(payload.code || "").trim();
    const fingerprint = String(payload.deviceFingerprint || "web-default").trim();
    const rec = [...store.otps].reverse().find((o) => o.email === email && !o.used);
    if (!rec) return { ok: false, error: "No active OTP found" };
    if (nowMs > rec.expiresAtMs) return { ok: false, error: "OTP expired" };
    if (rec.attempts >= 5) return { ok: false, error: "Max OTP attempts exceeded" };
    rec.attempts += 1;
    if (rec.code !== code) return { ok: false, error: "Invalid OTP code" };
    rec.used = true;

    const token = `usr_${Buffer.from(`${email}:${nowMs}`).toString("base64url")}`;
    store.verifiedUsers[token] = {
      email,
      verifiedAtMs: nowMs,
      deviceFingerprint: fingerprint,
    };
    return { ok: true, sessionToken: token };
  }

  if (step === "verify_admin_totp") {
    const adminId = String(payload.adminId || "super-admin-001").trim();
    const totpCode = String(payload.totpCode || "").trim();
    const verifyFn = (foundation as Record<string, unknown>).verifyTotpToken;
    const ok =
      typeof verifyFn === "function"
        ? Boolean(verifyFn(store.adminTotpSecret, totpCode, nowMs))
        : [-1, 0, 1].some((w) => generateTotp(store.adminTotpSecret, w, nowMs) === totpCode);
    if (!ok) {
      return { ok: false, error: "Invalid TOTP 2FA code" };
    }
    const adminToken = `adm_${Buffer.from(`${adminId}:${nowMs}`).toString("base64url")}`;
    store.adminSessions[adminToken] = {
      adminId,
      totpVerifiedAtMs: nowMs,
    };
    return { ok: true, sessionToken: adminToken };
  }

  return { ok: false, error: "Unsupported auth step" };
}