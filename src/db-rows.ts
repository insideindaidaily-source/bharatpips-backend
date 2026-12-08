import fs from "fs";
import path from "path";

const STORE_FILE = path.join(process.cwd(), "data", "bharatpips-platform-rows.json");
let poolPromise: Promise<any> | null = null;
let schemaReady = false;

export interface PlatformRowData {
  journalByUser: Record<string, any[]>;
  players: any[];
  kycRecords: Record<string, any>;
  lockedEmails: string[];
  tickets: any[];
  deskChats: Record<string, any[]>;
  competitions: any[];
  updatedAt: string;
}

const EMPTY_ROW: PlatformRowData = {
  players: [],
  kycRecords: {},
  lockedEmails: [],
  tickets: [],
  deskChats: {},
  competitions: [],
  journalByUser: {},
  updatedAt: new Date(0).toISOString(),
};

function readFileRow(): PlatformRowData {
  try {
    if (!fs.existsSync(STORE_FILE)) return { ...EMPTY_ROW };
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
    return {
      players: Array.isArray(parsed.players) ? parsed.players : [],
      kycRecords: parsed.kycRecords && typeof parsed.kycRecords === "object" ? parsed.kycRecords : {},
      lockedEmails: Array.isArray(parsed.lockedEmails) ? parsed.lockedEmails : [],
      tickets: Array.isArray(parsed.tickets) ? parsed.tickets : [],
      deskChats: parsed.deskChats && typeof parsed.deskChats === "object" ? parsed.deskChats : {},
      competitions: Array.isArray(parsed.competitions) ? parsed.competitions : [],
      journalByUser: parsed.journalByUser && typeof parsed.journalByUser === "object" ? parsed.journalByUser : {},
      updatedAt: String(parsed.updatedAt || new Date().toISOString()),
    };
  } catch {
    return { ...EMPTY_ROW };
  }
}

function writeFileRow(row: PlatformRowData): void {
  fs.writeFileSync(STORE_FILE, JSON.stringify(row, null, 2), "utf8");
}

async function getPgPool(): Promise<any | null> {
  const connStr = process.env.DATABASE_URL;
  if (!connStr) return null;
  if (!poolPromise) {
    poolPromise = (async () => {
      try {
        const pgMod: any = await import("pg");
        const PoolCtor = pgMod.Pool || pgMod.default?.Pool;
        if (!PoolCtor) return null;
        const pool = new PoolCtor({
          connectionString: connStr,
          ssl: connStr.includes("localhost") || connStr.includes("127.0.0.1")
            ? false
            : { rejectUnauthorized: false },
        });
        await pool.query(`
          CREATE TABLE IF NOT EXISTS bharatpips_platform_store (
            row_id TEXT PRIMARY KEY,
            players_json JSONB NOT NULL DEFAULT '[]'::jsonb,
            kyc_json JSONB NOT NULL DEFAULT '{}'::jsonb,
            locked_emails_json JSONB NOT NULL DEFAULT '[]'::jsonb,
            tickets_json JSONB NOT NULL DEFAULT '[]'::jsonb,
            desk_chats_json JSONB NOT NULL DEFAULT '{}'::jsonb,
            competitions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
            journal_json JSONB NOT NULL DEFAULT '{}'::jsonb,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );
          INSERT INTO bharatpips_platform_store (row_id)
          VALUES ('default')
          ON CONFLICT (row_id) DO NOTHING;
        `);
        schemaReady = true;
        return pool;
      } catch {
        return null;
      }
    })();
  }
  return poolPromise;
}

export async function loadPlatformRow(): Promise<PlatformRowData> {
  const fileRow = readFileRow();
  const pool = await getPgPool();
  if (!pool || !schemaReady) return fileRow;

  try {
    const res = await pool.query(
      "SELECT players_json, kyc_json, locked_emails_json, tickets_json, desk_chats_json, competitions_json, journal_json, updated_at FROM bharatpips_platform_store WHERE row_id = 'default'"
    );
    if (!res.rows || !res.rows[0]) return fileRow;
    const r = res.rows[0];
    const dbRow: PlatformRowData = {
      players: Array.isArray(r.players_json) ? r.players_json : [],
      kycRecords: r.kyc_json && typeof r.kyc_json === "object" ? r.kyc_json : {},
      lockedEmails: Array.isArray(r.locked_emails_json) ? r.locked_emails_json : [],
      tickets: Array.isArray(r.tickets_json) ? r.tickets_json : [],
      deskChats: r.desk_chats_json && typeof r.desk_chats_json === "object" ? r.desk_chats_json : {},
      competitions: Array.isArray(r.competitions_json) ? r.competitions_json : [],
      journalByUser: r.journal_json && typeof r.journal_json === "object" ? r.journal_json : {},
      updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : new Date().toISOString(),
    };
    const merged: PlatformRowData = {
      players: dbRow.players.length ? dbRow.players : fileRow.players,
      kycRecords: Object.keys(dbRow.kycRecords).length ? dbRow.kycRecords : fileRow.kycRecords,
      lockedEmails: dbRow.lockedEmails.length ? dbRow.lockedEmails : fileRow.lockedEmails,
      tickets: dbRow.tickets.length ? dbRow.tickets : fileRow.tickets,
      deskChats: Object.keys(dbRow.deskChats).length ? dbRow.deskChats : fileRow.deskChats,
      competitions: dbRow.competitions.length ? dbRow.competitions : fileRow.competitions,
      journalByUser: Object.keys(dbRow.journalByUser).length ? dbRow.journalByUser : fileRow.journalByUser,
      updatedAt: new Date().toISOString(),
    };
    writeFileRow(merged);
    return merged;
  } catch {
    return fileRow;
  }
}

export async function savePlatformRow(incoming: Partial<PlatformRowData>): Promise<PlatformRowData> {
  const cur = await loadPlatformRow();
  const next: PlatformRowData = {
    players: Array.isArray(incoming.players) ? incoming.players : cur.players,
    kycRecords: incoming.kycRecords && typeof incoming.kycRecords === "object"
      ? { ...cur.kycRecords, ...incoming.kycRecords }
      : cur.kycRecords,
    lockedEmails: Array.isArray(incoming.lockedEmails)
      ? Array.from(new Set([...cur.lockedEmails, ...incoming.lockedEmails]))
      : cur.lockedEmails,
    tickets: Array.isArray(incoming.tickets) ? incoming.tickets : cur.tickets,
    deskChats: incoming.deskChats && typeof incoming.deskChats === "object"
      ? { ...cur.deskChats, ...incoming.deskChats }
      : cur.deskChats,
    competitions: Array.isArray(incoming.competitions) ? incoming.competitions : cur.competitions,
    journalByUser: incoming.journalByUser && typeof incoming.journalByUser === "object" ? { ...cur.journalByUser, ...incoming.journalByUser } : cur.journalByUser,
    updatedAt: new Date().toISOString(),
  };

  writeFileRow(next);
  const pool = await getPgPool();
  if (pool && schemaReady) {
    try {
      await pool.query(
        `UPDATE bharatpips_platform_store
         SET players_json = $1::jsonb,
             kyc_json = $2::jsonb,
             locked_emails_json = $3::jsonb,
             tickets_json = $4::jsonb,
             desk_chats_json = $5::jsonb,
             competitions_json = $6::jsonb,
             journal_json = $7::jsonb,
             updated_at = NOW()
         WHERE row_id = 'default'`,
        [
          JSON.stringify(next.players),
          JSON.stringify(next.kycRecords),
          JSON.stringify(next.lockedEmails),
          JSON.stringify(next.tickets),
          JSON.stringify(next.deskChats),
          JSON.stringify(next.competitions),
          JSON.stringify(next.journalByUser),
        ]
      );
    } catch {
      // File store remains intact
    }
  }
  return next;
}
