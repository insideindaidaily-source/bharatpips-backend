const crypto = require("crypto");

function getKey() {
  const raw = process.env.KYC_ENCRYPTION_KEY || "bharatpips-dev-kyc-key-change-in-prod-32b";
  return crypto.createHash("sha256").update(raw).digest();
}

function encryptField(plainText) {
  const str = String(plainText ?? "");
  if (!str) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const enc = Buffer.concat([cipher.update(str, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

function decryptField(payload) {
  if (!payload || !String(payload).includes(":")) return "";
  const parts = String(payload).split(":");
  if (parts.length !== 3) return "";
  const iv = Buffer.from(parts[0], "hex");
  const tag = Buffer.from(parts[1], "hex");
  const enc = Buffer.from(parts[2], "hex");
  const decipher = crypto.createDecipheriv("aes-256-gcm", getKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}

function hashOtp(otp) {
  return crypto.createHash("sha256").update(String(otp)).digest("hex");
}

module.exports = { encryptField, decryptField, hashOtp };