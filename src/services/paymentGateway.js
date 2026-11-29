const crypto = require("crypto");

function toCents(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

function verifyHmacSignature(rawBodyString, signatureHeader, secret) {
  if (!rawBodyString || !signatureHeader || !secret) return false;
  const expected = crypto
    .createHmac("sha256", String(secret))
    .update(String(rawBodyString), "utf8")
    .digest("hex");
  const provided = String(signatureHeader).replace(/^sha256=/i, "").trim();
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function buildOrderRef() {
  return "bp_ord_" + Date.now() + "_" + crypto.randomBytes(4).toString("hex");
}

module.exports = { toCents, verifyHmacSignature, buildOrderRef };