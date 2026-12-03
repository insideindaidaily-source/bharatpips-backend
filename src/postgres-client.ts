import pg from "pg";

const { Pool } = pg;

let pool: pg.Pool | null = null;

export function getPostgresPool(): pg.Pool | null {
  const connStr = String(process.env.DATABASE_URL || "").trim();
  if (!connStr) return null;
  if (!pool) {
    pool = new Pool({
      connectionString: connStr,
      ssl: connStr.includes("localhost") || connStr.includes("127.0.0.1")
        ? false
        : { rejectUnauthorized: false },
    });
  }
  return pool;
}

export async function checkPostgresConnection(): Promise<{
  connected: boolean;
  serverTime?: string;
  error?: string;
}> {
  const p = getPostgresPool();
  if (!p) {
    return { connected: false, error: "DATABASE_URL not configured" };
  }
  try {
    const res = await p.query("SELECT NOW() AS server_time");
    return { connected: true, serverTime: String(res.rows[0]?.server_time || "") };
  } catch (err) {
    return { connected: false, error: err instanceof Error ? err.message : String(err) };
  }
}