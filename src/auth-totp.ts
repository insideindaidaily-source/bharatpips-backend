import crypto from "crypto";
import type { UserRole } from "./foundation.ts";

export type OtpPurpose = "login" | "admin_login";

export interface OtpRecord {
  email: string;
  purpose: OtpPurpose;
  codeHash: string;
  attempts: number;
  maxAttempts: number;
  expiresAtMs: number;
  consumedAtMs: number | null;
}

export interface DeviceFingerprintRecord {
  profileId: string;
  fingerprintHash: string;
  ip: string | null;
  lastSeenAtMs: number;
}

export interface AuthSessionTokens {
  accessToken: string;
  refreshToken: string;
  requiresTotpEnrollment?: boolean;
  requiresTotpVerify?: boolean;
}

const DISPOSABLE_DOMAINS = new Set([
  "mailinator.com",
  "tempmail.com",
  "guerrillamail.com",
  "10minutemail.com",
  "yopmail.com",
  "trashmail.com",
]);

export function isDisposableEmail(email: string): boolean {
  const domain = email.trim().toLowerCase().split("@")[1] || "";
  return !domain || DISPOSABLE_DOMAINS.has(domain);
}

export function generateSixDigitOtp(): string {
  return crypto.randomInt(100000, 999999).toString();
}

export function hashOtpCode(email: string, code: string): string {
  return crypto
    .createHash("sha256")
    .update(`${email.trim().toLowerCase()}:${code.trim()}`)
    .digest("hex");
}

export function createOtpRecord(email: string, code: string, purpose: OtpPurpose): OtpRecord {
  const normalized = email.trim().toLowerCase();
  return {
    email: normalized,
    purpose,
    codeHash: hashOtpCode(normalized, code),
    attempts: 0,
    maxAttempts: 5,
    expiresAtMs: Date.now() + 5 * 60 * 1000,
    consumedAtMs: null,
  };
}

export function verifyOtpRecord(
  record: OtpRecord,
  submittedCode: string,
  nowMs: number = Date.now()
): { ok: boolean; reason?: string } {
  if (record.consumedAtMs !== null) {
    return { ok: false, reason: "OTP already used" };
  }
  if (nowMs > record.expiresAtMs) {
    return { ok: false, reason: "OTP expired" };
  }
  if (record.attempts >= record.maxAttempts) {
    return { ok: false, reason: "Max OTP attempts exceeded" };
  }
  record.attempts += 1;
  const expected = Buffer.from(record.codeHash, "hex");
  const actual = Buffer.from(hashOtpCode(record.email, submittedCode), "hex");
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return { ok: false, reason: "Invalid OTP code" };
  }
  record.consumedAtMs = nowMs;
  return { ok: true };
}

export function generateBase32Secret(byteLen: number = 20): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes = crypto.randomBytes(byteLen);
  let bits = 0;
  let value = 0;
  let output = "";
  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += alphabet[(value << (5 - bits)) & 31];
  }
  return output;
}

function decodeBase32(secret: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = secret.toUpperCase().replace(/=+$/, "").replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 1) {
    const idx = alphabet.indexOf(clean[i]);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function computeTotpCode(secretBase32: string, unixSeconds: number = Math.floor(Date.now() / 1000)): string {
  const counter = Math.floor(unixSeconds / 30);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter), 0);
  const key = decodeBase32(secretBase32);
  const hmac = crypto.createHmac("sha1", key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeNum =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(codeNum % 1000000).padStart(6, "0");
}

export function verifyTotpCode(
  secretBase32: string,
  token: string,
  unixSeconds: number = Math.floor(Date.now() / 1000),
  windowSteps: number = 1
): boolean {
  const cleanToken = token.trim();
  if (!/^\d{6}$/.test(cleanToken)) return false;
  for (let step = -windowSteps; step <= windowSteps; step += 1) {
    const candidate = computeTotpCode(secretBase32, unixSeconds + step * 30);
    if (candidate === cleanToken) return true;
  }
  return false;
}

export function isAdminRole(role: UserRole): boolean {
  return role === "admin" || role === "super_admin";
}

export function recordDeviceFingerprint(
  store: DeviceFingerprintRecord[],
  profileId: string,
  fingerprintHash: string,
  ip: string | null,
  nowMs: number = Date.now()
): DeviceFingerprintRecord {
  const existing = store.find(
    (r) => r.profileId === profileId && r.fingerprintHash === fingerprintHash
  );
  if (existing) {
    existing.ip = ip ?? existing.ip;
    existing.lastSeenAtMs = nowMs;
    return existing;
  }
  const created: DeviceFingerprintRecord = {
    profileId,
    fingerprintHash,
    ip,
    lastSeenAtMs: nowMs,
  };
  store.push(created);
  return created;
}