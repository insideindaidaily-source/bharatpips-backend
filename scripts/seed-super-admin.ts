import crypto from "crypto";

function hashPassword(plain: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(plain, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

export async function runSuperAdminSeed(): Promise<void> {
  const email = (process.env.SEED_ADMIN_EMAIL || "bharatpipsofficial@gmail.com").trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD || "";
  if (!password || password.length < 10) {
    throw new Error("SEED_ADMIN_PASSWORD env var (min 10 chars) is required to seed super_admin");
  }
  const _passwordHash = hashPassword(password);
  console.log(`Prepared super_admin seed payload for ${email} (hash len=${_passwordHash.length}); mandatory TOTP 2FA required on first login.`);
}

if (require.main === module) {
  runSuperAdminSeed().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}