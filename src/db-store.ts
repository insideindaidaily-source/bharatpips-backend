import fs from "node:fs";
import path from "node:path";

export type StorageBackendMode = "postgres_env_configured" | "local_json_fallback";

export interface DbRuntimeConfig {
  mode: StorageBackendMode;
  databaseUrlPresent: boolean;
  supabaseUrl: string | null;
  storeFilePath: string;
}

export function resolveDbRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): DbRuntimeConfig {
  const dbUrl = String(env.DATABASE_URL || "").trim();
  const supaUrl = String(env.SUPABASE_URL || "").trim() || null;
  return {
    mode: dbUrl.length > 0 ? "postgres_env_configured" : "local_json_fallback",
    databaseUrlPresent: dbUrl.length > 0,
    supabaseUrl: supaUrl,
    storeFilePath: path.resolve(cwd, "data", "bharatpips-store.json"),
  };
}

export function ensureLocalStoreDirectory(storeFilePath: string): void {
  const dir = path.dirname(storeFilePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}