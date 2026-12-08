import nodemailer from "nodemailer";
import { createAuthSessionStore, handleAuthAction } from "./auth-routes.ts";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { BP_DESIGN_TOKENS } from "./foundation.ts";
import { resolveBrandLogoSpec } from "./branding.ts";
import { resolveDbRuntimeConfig, ensureLocalStoreDirectory } from "./db-store.ts";
import { getPostgresPool, checkPostgresConnection } from "./postgres-client.ts";
import { getPgDerivedBalance, appendPgLedgerEntryIdempotent } from "./postgres-ledger.ts";
import { applyCouponDiscount, type LedgerEntryRecord } from "./wallet-ledger.ts";
import {
  submitTopupRequest,
  approveTopupRequest,
  rejectTopupRequest,
  adminCashMove,
  type TopupRequestRecord,
  type CouponRecord,
  type AdminAuditRecord,
} from "./topup-cashflow.ts";
import {
  purchaseCompetitionEntry,
  type CompetitionConfig,
  type CompetitionEntryRecord,
  type ScopedTradingAccount,
} from "./competitions.ts";
import {
  openTradePosition,
  closeTradePositionIdempotent,
  evaluateAccountRulesOnTick,
  type CompetitionTradingRules,
  type TradingAccountState,
  type PositionRecord,
} from "./trading-rules.ts";
import { computeCompetitionLeaderboard } from "./leaderboard-payouts.ts";
import {
  createSupportTicket,
  updateSupportTicketStatus,
  pushNotification,
  markNotificationRead,
  raiseFraudFlag,
  resolveFraudFlag,
  type SupportTicketRecord,
  type NotificationRecord,
  type FraudFlagRecord,
} from "./ops-safety.ts";

const port = Number(process.env.PORT || 5000);
const host = process.env.HOST || "0.0.0.0";
const dataDir = path.resolve(process.cwd(), "data");
const dbCfg = resolveDbRuntimeConfig();
ensureLocalStoreDirectory(dbCfg.storeFilePath);
const storePath = dbCfg.storeFilePath;

interface PersistedState {
  userId: string;
  adminId: string;
  btcPrice: number;
  ledger: Array<{
    id: string;
    walletProfileId: string;
    type: LedgerEntryRecord["type"];
    amount: string;
    direction: LedgerEntryRecord["direction"];
    refType: string | null;
    refId: string | null;
    idempotencyKey: string;
    balanceAfter: string;
    createdBy: string | null;
    note: string | null;
    createdAtMs: number;
  }>;
  coupons: Array<{
    id: string;
    code: string;
    active: boolean;
    type: "percent" | "flat";
    value: string;
    usageLimit: number | null;
    usedCount: number;
    expiresAtMs: number | null;
  }>;
  topupRequests: Array<{
    id: string;
    profileId: string;
    claimedAmount: string;
    approvedAmount: string | null;
    utr: string;
    couponId: string | null;
    status: TopupRequestRecord["status"];
    duplicateFlag: boolean;
    rejectReason: string | null;
    expiresAtMs: number;
    createdAtMs: number;
  }>;
  utrRegistry: string[];
  audits: AdminAuditRecord[];
  tickets: SupportTicketRecord[];
  notifications: NotificationRecord[];
  fraudFlags: FraudFlagRecord[];
  competition: {
    id: string;
    name: string;
    entryType: "free" | "paid";
    entryPrice: string;
    startingBalance: string;
    status: CompetitionConfig["status"];
    isPublished: boolean;
    startAtMs: number;
    endAtMs: number;
    registrationDeadlineMs: number;
    maxParticipants: number | null;
    waitlistEnabled: boolean;
    minParticipants: number;
    maxEntriesPerUser: number;
    freezeMinutes: number;
    rules: {
      dailyDdPct: number;
      maxDdPct: number;
      profitTargetPct: number;
      durationDays: number;
      allowedSymbols: string[];
      allowedLeverages: number[];
      minTradingDays: number;
      startingBalance: string;
    };
  };
  compEntries: CompetitionEntryRecord[];
  scopedAccounts: Array<{
    id: string;
    entryId: string;
    profileId: string;
    competitionId: string;
    balance: string;
    equity: string;
    highWaterMark: string;
    dailyStartEquity: string;
    state: ScopedTradingAccount["state"];
  }>;
  accountStates: Record<
    string,
    {
      id: string;
      startingBalance: string;
      balance: string;
      equity: string;
      highWaterMark: string;
      dailyStartEquity: string;
      tradingDaysCount: number;
      state: TradingAccountState["state"];
      breachedAtMs: number | null;
      breachReason: string | null;
      warning80Sent: boolean;
    }
  >;
  positions: Array<{
    id: string;
    accountId: string;
    symbol: string;
    side: PositionRecord["side"];
    qty: number;
    leverage: number;
    entryPrice: number;
    sl: number | null;
    tp: number | null;
    openAtMs: number;
    closeAtMs: number | null;
    closePrice: number | null;
    pnl: string | null;
    closeIdempotencyKey?: string;
    status: PositionRecord["status"];
  }>;
}

function createInitialState(): PersistedState {
  const now = Date.now();
  return {
    userId: "trader-001",
    adminId: "super-admin-001",
    btcPrice: 95000,
    ledger: [
      {
        id: "led_1",
        walletProfileId: "trader-001",
        type: "topup_credit",
        amount: "2500",
        direction: "credit",
        refType: null,
        refId: null,
        idempotencyKey: "init-bpc-2500",
        balanceAfter: "2500",
        createdBy: null,
        note: "Starting BPC wallet balance",
        createdAtMs: now,
      },
    ],
    coupons: [
      {
        id: "cpn-1",
        code: "BHARAT20",
        active: true,
        type: "percent",
        value: "20",
        usageLimit: 100,
        usedCount: 0,
        expiresAtMs: null,
      },
    ],
    topupRequests: [],
    utrRegistry: [],
    audits: [],
    tickets: [],
    notifications: [
      {
        id: "notif_init",
        profileId: "trader-001",
        title: "Welcome to BharatPips",
        body: "Your BPC wallet and trading terminal are ready.",
        read: false,
        createdAtMs: now,
      },
    ],
    fraudFlags: [],
    competition: {
      id: "comp-btc-pro",
      name: "BharatPips BTC Pro Cup",
      entryType: "paid",
      entryPrice: "500",
      startingBalance: "100000",
      status: "upcoming",
      isPublished: true,
      startAtMs: now + 3600_000,
      endAtMs: now + 86400_000,
      registrationDeadlineMs: now + 3000_000,
      maxParticipants: 100,
      waitlistEnabled: true,
      minParticipants: 1,
      maxEntriesPerUser: 2,
      freezeMinutes: 15,
      rules: {
        dailyDdPct: 5,
        maxDdPct: 10,
        profitTargetPct: 10,
        durationDays: 7,
        allowedSymbols: ["BTCUSD"],
        allowedLeverages: [1, 10, 50, 100],
        minTradingDays: 1,
        startingBalance: "100000",
      },
    },
    compEntries: [],
    scopedAccounts: [],
    accountStates: {},
    positions: [],
  };
}

// BP_PERSIST_USERS_GUARD
function mergePersistentUsers(incomingUsers: any[], fallbackUsers: any[]): any[] {
  const map = new Map<string, any>();
  for (const u of (Array.isArray(fallbackUsers) ? fallbackUsers : [])) {
    if (u && typeof u === "object") {
      const key = String(u.bpId || u.email || "").trim().toUpperCase();
      if (key) map.set(key, u);
    }
  }
  for (const u of (Array.isArray(incomingUsers) ? incomingUsers : [])) {
    if (u && typeof u === "object") {
      const key = String(u.bpId || u.email || "").trim().toUpperCase();
      if (key) {
        const prev = map.get(key);
        map.set(key, prev ? Object.assign({}, prev, u) : u);
      }
    }
  }
  return Array.from(map.values());
}
// BP_PG_STATE_SYNC
let pgStateInitPromise: Promise<void> | null = null;
function ensurePgStateTable(pool: any): Promise<void> {
  if (!pool) return Promise.resolve();
  if (!pgStateInitPromise) {
    pgStateInitPromise = pool
      .query(
        "CREATE TABLE IF NOT EXISTS bharatpips_state (id TEXT PRIMARY KEY, payload JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())"
      )
      .then(() => undefined)
      .catch(() => {
        pgStateInitPromise = null;
      });
  }
  return pgStateInitPromise ?? Promise.resolve();
}
function syncStateToPostgres(state: PersistedState): void {
  try {
    const pool: any = typeof getPostgresPool === "function" ? getPostgresPool() : null;
    if (!pool) return;
    const serialized = JSON.stringify(state);
    void ensurePgStateTable(pool)
      .then(() =>
        pool.query(
          "INSERT INTO bharatpips_state (id, payload, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()",
          ["default", serialized]
        )
      )
      .catch(() => {});
  } catch (_e) {}
}
async function hydrateStateFromPostgres(): Promise<void> {
  try {
    const pool: any = typeof getPostgresPool === "function" ? getPostgresPool() : null;
    if (!pool) return;
    await ensurePgStateTable(pool);
    const res = await pool.query("SELECT payload FROM bharatpips_state WHERE id = $1 LIMIT 1", ["default"]);
    const dbPayload = res && Array.isArray(res.rows) && res.rows[0] ? res.rows[0].payload : null;
    if (dbPayload && typeof dbPayload === "object") {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(storePath, JSON.stringify(dbPayload, null, 2), "utf8");
    } else if (fs.existsSync(storePath)) {
      const localRaw = JSON.parse(fs.readFileSync(storePath, "utf8"));
      if (localRaw && typeof localRaw === "object") {
        await pool.query(
          "INSERT INTO bharatpips_state (id, payload, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (id) DO NOTHING",
          ["default", JSON.stringify(localRaw)]
        );
      }
    }
  } catch (_e) {}
}
function saveState(state: PersistedState): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify(state, null, 2), "utf8");
  syncStateToPostgres(state);
}

function loadState(): PersistedState {
  if (!fs.existsSync(storePath)) {
    const initial = createInitialState();
    saveState(initial);
    return initial;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(storePath, "utf8")) as Partial<PersistedState>;
    const base = createInitialState();
    return {
      ...base,
      ...raw,
      tickets: Array.isArray(raw.tickets) ? raw.tickets : [],
      notifications: Array.isArray(raw.notifications) ? raw.notifications : base.notifications,
      fraudFlags: Array.isArray(raw.fraudFlags) ? raw.fraudFlags : [],
// BP_PRESERVE_PERSISTED_ARRAYS
// BP_WIRE_MERGE_PERSISTENT_USERS
      compEntries: Array.isArray((raw as any).compEntries) ? (raw as any).compEntries : base.compEntries,
      ledger: Array.isArray(raw.ledger) ? raw.ledger : base.ledger,
    };
  } catch {
// BP_SAFE_LOAD_CATCH_AND_MERGE
    return createInitialState();
  }
}

function toBigLedger(s: PersistedState): LedgerEntryRecord[] {
  return s.ledger.map((e) => ({ ...e, amount: BigInt(e.amount), balanceAfter: BigInt(e.balanceAfter) }));
}
function fromBigLedger(entries: LedgerEntryRecord[]): PersistedState["ledger"] {
  return entries.map((e) => ({ ...e, amount: e.amount.toString(), balanceAfter: e.balanceAfter.toString() }));
}
function toBigCoupons(s: PersistedState): CouponRecord[] {
  return s.coupons.map((c) => ({ ...c, value: BigInt(c.value) }));
}
function fromBigCoupons(list: CouponRecord[]): PersistedState["coupons"] {
  return list.map((c) => ({ ...c, value: c.value.toString() }));
}
function toBigTopups(s: PersistedState): TopupRequestRecord[] {
  return s.topupRequests.map((r) => ({
    ...r,
    claimedAmount: BigInt(r.claimedAmount),
    approvedAmount: r.approvedAmount !== null ? BigInt(r.approvedAmount) : null,
  }));
}
function fromBigTopups(list: TopupRequestRecord[]): PersistedState["topupRequests"] {
  return list.map((r) => ({
    ...r,
    claimedAmount: r.claimedAmount.toString(),
    approvedAmount: r.approvedAmount !== null ? r.approvedAmount.toString() : null,
  }));
}
function toBigComp(s: PersistedState): CompetitionConfig {
  return { ...s.competition, entryPrice: BigInt(s.competition.entryPrice), startingBalance: BigInt(s.competition.startingBalance) };
}
function toBigRules(s: PersistedState): CompetitionTradingRules {
  return { ...s.competition.rules, startingBalance: BigInt(s.competition.rules.startingBalance) };
}
function toBigScopedAccounts(s: PersistedState): ScopedTradingAccount[] {
  return s.scopedAccounts.map((a) => ({
    ...a,
    balance: BigInt(a.balance),
    equity: BigInt(a.equity),
    highWaterMark: BigInt(a.highWaterMark),
    dailyStartEquity: BigInt(a.dailyStartEquity),
  }));
}
function fromBigScopedAccounts(list: ScopedTradingAccount[]): PersistedState["scopedAccounts"] {
  return list.map((a) => ({
    ...a,
    balance: a.balance.toString(),
    equity: a.equity.toString(),
    highWaterMark: a.highWaterMark.toString(),
    dailyStartEquity: a.dailyStartEquity.toString(),
  }));
}
function toBigPositions(s: PersistedState): PositionRecord[] {
  return s.positions.map((p) => ({ ...p, pnl: p.pnl !== null ? BigInt(p.pnl) : null }));
}
function fromBigPositions(list: PositionRecord[]): PersistedState["positions"] {
  return list.map((p) => ({ ...p, pnl: p.pnl !== null ? p.pnl.toString() : null }));
}

function buildViewPayload(state: PersistedState) {
  const ledgerBig = toBigLedger(state);
  const rulesBig = toBigRules(state);
  const posBig = toBigPositions(state);

  let walletBal = 0n;
  for (const e of ledgerBig) {
    if (e.walletProfileId === state.userId) {
      walletBal += e.direction === "credit" ? e.amount : -e.amount;
    }
  }

  const accKeys = Object.keys(state.accountStates);
  const firstAccId = accKeys[0];
  let activeAccView: Record<string, unknown> | null = null;

  if (firstAccId) {
    const rawAcc = state.accountStates[firstAccId];
    const accState: TradingAccountState = {
      id: rawAcc.id,
      startingBalance: BigInt(rawAcc.startingBalance),
      balance: BigInt(rawAcc.balance),
      equity: BigInt(rawAcc.equity),
      highWaterMark: BigInt(rawAcc.highWaterMark),
      dailyStartEquity: BigInt(rawAcc.dailyStartEquity),
      tradingDaysCount: rawAcc.tradingDaysCount,
      state: rawAcc.state,
      breachedAtMs: rawAcc.breachedAtMs,
      breachReason: rawAcc.breachReason,
      warning80Sent: rawAcc.warning80Sent,
    };

    evaluateAccountRulesOnTick({
      account: accState,
      rules: rulesBig,
      openPositions: posBig,
      markPrices: { BTCUSD: state.btcPrice },
      contractMultiplier: 1,
    });

    state.accountStates[firstAccId] = {
      id: accState.id,
      startingBalance: accState.startingBalance.toString(),
      balance: accState.balance.toString(),
      equity: accState.equity.toString(),
      highWaterMark: accState.highWaterMark.toString(),
      dailyStartEquity: accState.dailyStartEquity.toString(),
      tradingDaysCount: accState.tradingDaysCount,
      state: accState.state,
      breachedAtMs: accState.breachedAtMs,
      breachReason: accState.breachReason,
      warning80Sent: accState.warning80Sent,
    };
    state.positions = fromBigPositions(posBig);
    saveState(state);

    activeAccView = {
      id: accState.id,
      state: accState.state,
      balance: accState.balance.toString(),
      equity: accState.equity.toString(),
      highWaterMark: accState.highWaterMark.toString(),
      dailyStartEquity: accState.dailyStartEquity.toString(),
      warning80Sent: accState.warning80Sent,
      breachReason: accState.breachReason,
    };
  }

  const candidates = Object.values(state.accountStates).map((a) => {
    const eq = BigInt(a.equity);
    const hwm = BigInt(a.highWaterMark);
    const ddPct = hwm > eq ? Number(((hwm - eq) * 10000n) / hwm) / 100 : 0;
    return {
      accountId: a.id,
      profileId: state.userId,
      displayName: "You (Trader)",
      startingBalance: BigInt(a.startingBalance),
      equity: eq,
      maxDrawdownPctUsed: ddPct,
      tradesCount: state.positions.filter((p) => p.accountId === a.id).length,
      lastTradeCloseAtMs: Date.now(),
      state: a.state,
    };
  });

  candidates.push({
    accountId: "acc-rival-1",
    profileId: "rival-1",
    displayName: "Aarav FX",
    startingBalance: 100000n,
    equity: 104500n,
    maxDrawdownPctUsed: 1.1,
    tradesCount: 4,
    lastTradeCloseAtMs: Date.now() - 10000,
    state: "active",
  });

  const leaderboard = computeCompetitionLeaderboard(candidates);
  const unreadNotifications = state.notifications.filter((n) => !n.read).length;

  return {
    ok: true,
    dbMode: dbCfg.mode,
    tokens: BP_DESIGN_TOKENS,
    logo: resolveBrandLogoSpec(),
    btcPrice: state.btcPrice,
    wallet: {
      profileId: state.userId,
      balanceBpc: walletBal.toString(),
      ledger: state.ledger.slice().reverse(),
    },
    coupons: state.coupons,
    topupRequests: state.topupRequests.slice().reverse(),
    competition: {
      id: state.competition.id,
      name: state.competition.name,
      entryPrice: state.competition.entryPrice,
      startingBalance: state.competition.startingBalance,
      status: state.competition.status,
      entriesCount: state.compEntries.length,
      rules: state.competition.rules,
    },
    tradingAccount: activeAccView,
    positions: state.positions.slice().reverse(),
    leaderboard,
    audits: state.audits.slice().reverse(),
    tickets: state.tickets.slice().reverse(),
    notifications: state.notifications.slice().reverse(),
    unreadNotifications,
    fraudFlags: state.fraudFlags.slice().reverse(),
  };
}

async function syncLatestLedgerEntryToPostgres(
  state: PersistedState,
  ledgerBig: LedgerEntryRecord[]
): Promise<{ synced: boolean; pgBalance?: string; error?: string }> {
  const pool = getPostgresPool();
  if (!pool) return { synced: false };

  const lastEntry = ledgerBig[ledgerBig.length - 1];
  if (!lastEntry || lastEntry.walletProfileId !== state.userId) {
    return { synced: false };
  }

  const res = await appendPgLedgerEntryIdempotent(pool, {
    walletProfileId: lastEntry.walletProfileId,
    type: lastEntry.type,
    amount: lastEntry.amount,
    direction: lastEntry.direction,
    idempotencyKey: lastEntry.idempotencyKey,
    refType: lastEntry.refType,
    refId: lastEntry.refId,
    createdBy: lastEntry.createdBy,
    note: lastEntry.note,
  });

  if (!res.ok) {
    return { synced: false, error: res.error };
  }

  const verifiedBal = await getPgDerivedBalance(pool, state.userId);
  return { synced: true, pgBalance: verifiedBal.toString() };
}
function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const anyReq = req as any;
  if (anyReq.__bpParsedBody && typeof anyReq.__bpParsedBody === "object") {
    return Promise.resolve(anyReq.__bpParsedBody as Record<string, unknown>);
  }
  if (anyReq.__bpBodyPromise) {
    return anyReq.__bpBodyPromise as Promise<Record<string, unknown>>;
  }
  anyReq.__bpBodyPromise = new Promise<Record<string, unknown>>((resolve) => {
    let settled = false;
    const finish = (val: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      anyReq.__bpParsedBody = val;
      resolve(val);
    };
    if (req.readableEnded || req.complete) {
      finish({});
      return;
    }
    let raw = "";
    const timer = setTimeout(() => finish({}), 5000);
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      clearTimeout(timer);
      try {
        finish(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch {
        finish({});
      }
    });
    req.on("error", () => {
      clearTimeout(timer);
      finish({});
    });
    req.on("close", () => {
      clearTimeout(timer);
      if (!settled) finish({});
    });
  });
  return anyReq.__bpBodyPromise as Promise<Record<string, unknown>>;
}

const authStore = createAuthSessionStore();


import * as __bpNodeCrypto from "node:crypto";
(globalThis as any).__nodeCryptoSync = __bpNodeCrypto;

// BP_PROCESS_CRASH_GUARD
process.on("uncaughtException", (err: any) => {
  console.error("[uncaughtException]", err && err.stack ? err.stack : err);
});
process.on("unhandledRejection", (reason: any) => {
  console.error("[unhandledRejection]", reason);
});

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

  if (urlPath.startsWith("/health") && req.method === "GET") {
    const pgStatus = await checkPostgresConnection();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "bharatpips",
        db: pgStatus,
        ts: Date.now(),
      })
    );
    return;
  }

  if (urlPath === "/logo.png") {
    const logoPath = path.resolve(process.cwd(), "public", "logo.png");
    if (fs.existsSync(logoPath)) {
      res.writeHead(200, { "Content-Type": "image/png" });
      fs.createReadStream(logoPath).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end("logo.png not found");
    return;
  }



    

    

async function sendOtpViaSupabaseAuth(toEmail: string, shouldCreateUser: boolean) {
  const sbUrl = String(process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const sbKey = String(process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_KEY || "").trim();
  if (!sbUrl || !sbKey || typeof fetch !== "function") {
    return { sent: false, reason: "SUPABASE_URL or SUPABASE_ANON_KEY not set." };
  }
  const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ac ? setTimeout(() => ac.abort(), 3500) : null;
  try {
    const r = await fetch(sbUrl + "/auth/v1/otp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": sbKey,
        "Authorization": "Bearer " + sbKey
      },
      body: JSON.stringify({
        email: String(toEmail || "").trim().toLowerCase(),
        create_user: Boolean(shouldCreateUser)
      }),
      signal: ac ? ac.signal : undefined
    });
    if (timer) clearTimeout(timer);
    if (r.ok) {
      return { sent: true, provider: "supabase" };
    }
    const errText = await r.text();
    return { sent: false, reason: "Supabase OTP (" + r.status + "): " + errText.slice(0, 120) };
  } catch (e: any) {
    if (timer) clearTimeout(timer);
    return { sent: false, reason: "Supabase timeout/error: " + (e && e.name === "AbortError" ? "3.5s timeout" : (e && e.message ? e.message : String(e))) };
  }
}

async function verifyOtpViaSupabaseAuth(toEmail: string, tokenCode: string) {
  const sbUrl = String(process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const sbKey = String(process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_KEY || "").trim();
  if (!sbUrl || !sbKey || typeof fetch !== "function") {
    return { ok: false, configured: false };
  }
  const cleanEmail = String(toEmail || "").trim().toLowerCase();
  const cleanToken = String(tokenCode || "").trim();

  for (const otpType of ["email", "magiclink"]) {
    const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), 4500) : null;
    try {
      const r = await fetch(sbUrl + "/auth/v1/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": sbKey,
          "Authorization": "Bearer " + sbKey
        },
        body: JSON.stringify({
          email: cleanEmail,
          token: cleanToken,
          type: otpType
        }),
        signal: ac ? ac.signal : undefined
      });
      if (timer) clearTimeout(timer);
      if (r.ok) {
        const data = await r.json().catch(() => ({}));
        return { ok: true, configured: true, type: otpType, session: data };
      }
      const errText = await r.text();
      if (otpType === "magiclink") {
        return { ok: false, configured: true, error: "Supabase verify (" + r.status + "): " + errText.slice(0, 140) };
      }
    } catch (e: any) {
      if (timer) clearTimeout(timer);
      if (otpType === "magiclink") {
        return { ok: false, configured: true, error: "Supabase verify timeout/error: " + (e && e.name === "AbortError" ? "4.5s timeout" : (e && e.message ? e.message : String(e))) };
      }
    }
  }
  return { ok: false, configured: true, error: "Supabase verify failed." };
}


  
    const stAny: any = ((globalThis as any).__bpState ? (globalThis as any).__bpState : ((globalThis as any).__bpState = {}));
    if (!Array.isArray(stAny.users)) {
      stAny.users = [
        {
          bpId: "BP001",
          name: "BharatPips Admin",
          email: "bharatpipsofficial@gmail.com",
          role: "super_admin",
          status: "active",
          createdAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString(),
          walletBpc: 0,
          activeCompetition: null,
          joinedCompetitions: [],
          ledger: []
        }
      ];
    }
    if (typeof stAny.nextBpSeq !== "number") stAny.nextBpSeq = stAny.users.length + 1;
    if (!Array.isArray(stAny.coupons)) stAny.coupons = [];
    if (!Array.isArray(stAny.competitions)) stAny.competitions = [];
    if (!Array.isArray(stAny.payoutRequests)) stAny.payoutRequests = [];
    if (!Array.isArray(stAny.topupRequests)) stAny.topupRequests = [];
    if (!Array.isArray(stAny.audits)) stAny.audits = [];
    if (!stAny.competitionLeaderboards || typeof stAny.competitionLeaderboards !== "object") {
      stAny.competitionLeaderboards = {};
    }
    if (!stAny.initializedBpFlow) {
      stAny.initializedBpFlow = true;
      if (stAny.wallet) {
        stAny.wallet.balanceBpc = 0;
        stAny.wallet.ledger = [];
      }
      if (stAny.tradingAccount) {
        stAny.tradingAccount.balance = 0;
        stAny.tradingAccount.equity = 0;
        stAny.tradingAccount.state = "inactive";
        stAny.tradingAccount.competitionId = null;
      }
      stAny.competition = null;
    }

    
// --- Shared Support Tickets + Admin Open/Reply + 24h (Max 5 User Messages) Guard ---
const BP_TICKET_24H_MAX_MESSAGES = 5;
const BP_TICKET_24H_WINDOW_MS = 24 * 60 * 60 * 1000;

function bpEnsureTicketStore(st: any) {
  if (!st || typeof st !== "object") return [];
  if (!Array.isArray(st.supportTickets)) st.supportTickets = [];
  return st.supportTickets;
}

function bpCountUserMessagesLast24h(tickets: any[], userKey: string, nowMs = Date.now()) {
  const normUser = String(userKey || "guest").trim().toLowerCase() || "guest";
  const cutoff = nowMs - BP_TICKET_24H_WINDOW_MS;
  let count = 0;
  for (const t of tickets) {
    const tOwner = String(t?.userEmail || t?.userId || t?.email || "guest").trim().toLowerCase() || "guest";
    const msgs = Array.isArray(t?.messages) ? t.messages : [];
    for (const m of msgs) {
      const sender = String(m?.sender || m?.role || "").toLowerCase();
      const isUserMsg = sender === "user" || (!sender && tOwner === normUser);
      const mOwner = String(m?.userEmail || m?.userId || tOwner).trim().toLowerCase() || "guest";
      const ts = new Date(m?.createdAt || m?.timestamp || t?.createdAt || 0).getTime();
      if (isUserMsg && mOwner === normUser && ts >= cutoff) {
        count += 1;
      }
    }
  }
  return count;
}

function bpCheck24hLimit(tickets: any[], userKey: string, nowMs = Date.now()) {
  const used = bpCountUserMessagesLast24h(tickets, userKey, nowMs);
  return {
    allowed: used < BP_TICKET_24H_MAX_MESSAGES,
    used,
    remaining: Math.max(0, BP_TICKET_24H_MAX_MESSAGES - used),
    limit: BP_TICKET_24H_MAX_MESSAGES,
    windowHours: 24
  };
}

function getOrCreateBpUser(emailRaw: unknown, nameRaw?: unknown) {
      const em = String(emailRaw || "").trim().toLowerCase() || "bharatpipsofficial@gmail.com";
      let u = stAny.users.find((x: any) => String(x.email || "").toLowerCase() === em);
      const nowIso = new Date().toISOString();
      if (u) {
        u.lastActiveAt = nowIso;
        return u;
      }
      const seq = Math.max(Number(stAny.nextBpSeq || 1), Number((stAny.users || []).length + 1));
      stAny.nextBpSeq = seq + 1;
      const bpId = "BP" + String(seq).padStart(3, "0");
      u = {
        bpId,
        name: (nameRaw && String(nameRaw).trim()) || em.split("@")[0],
        email: em,
        role: em === "bharatpipsofficial@gmail.com" ? "super_admin" : "trader",
        status: "active",
        createdAt: nowIso,
        lastActiveAt: nowIso,
        walletBpc: 0,
        activeCompetition: null,
        joinedCompetitions: [],
        ledger: []
      };
// BP_SYNC_NEW_USER_TO_STORE
      stAny.users.push(u);
      try {
        if (typeof saveState === "function" && typeof loadState === "function") {
          const cur: any = loadState();
          cur.users = stAny.users;
          cur.nextBpSeq = stAny.nextBpSeq;
          saveState(cur);
        }
      } catch (_e) {}
      return u;
    }

    function refreshCompetitionLeaderboard(compId: unknown, participantName: unknown, bpId: unknown, startingCapital: unknown, equity: unknown, stateStr: unknown) {
      const key = String(compId || "");
      if (!key) return;
      const list = Array.isArray(stAny.competitionLeaderboards[key]) ? stAny.competitionLeaderboards[key] : [];
      const cap = Math.max(1, Number(startingCapital || 1));
      const pnlPct = Number((((Number(equity || cap) - cap) / cap) * 100).toFixed(2));
      const ddPct = Number((Math.max(0, (cap - Number(equity || cap)) / cap) * 100).toFixed(2));
      const existingIdx = list.findIndex((r: any) => r.bpId === bpId);
      const row = {
        bpId,
// BP_ROW_START_CAP
        startingCapital: cap,
        growthPct: pnlPct,
        displayName: participantName + " (" + bpId + ")",
        pnlPct,
        maxDrawdownPctUsed: ddPct,
        equity: Number(equity || cap),
        state: stateStr || "active"
      };
      if (existingIdx >= 0) list[existingIdx] = row;
      else list.push(row);
      list.sort((a: any, b: any) => Number(b.pnlPct || 0) - Number(a.pnlPct || 0));
      list.forEach((r: any, idx: number) => { r.rank = idx + 1; });
      stAny.competitionLeaderboards[key] = list;
    }

    if (req.method === "POST" && (urlPath === "/api/platform/action" || urlPath === "/api/admin/manage")) {
      const body = await readJsonBody(req);
      const act = String(body.action || "");

      const stAct: any = ((globalThis as any).__bpState ? (globalThis as any).__bpState : ((globalThis as any).__bpState = {}));
      if (!Array.isArray(stAct.users)) stAct.users = [];
      if (!Array.isArray(stAct.kycRequests)) stAct.kycRequests = [];
      if (!Array.isArray(stAct.audits)) stAct.audits = [];



      
      if (act === "submit_kyc") {
        const usr = getOrCreateBpUser(body.email, body.fullName || body.name);
        const kycObj = {
          bpId: usr.bpId,
          email: usr.email,
          fullName: String(body.fullName || usr.name || "").trim(),
          dob: String(body.dob || "").trim(),
          country: String(body.country || "India").trim(),
          stateName: String(body.stateName || "").trim(),
          city: String(body.city || "").trim(),
          address: String(body.address || "").trim(),
          pincode: String(body.pincode || "").trim(),
          panNumber: String(body.panNumber || "").trim().toUpperCase(),
          idType: String(body.idType || "Aadhaar").trim(),
          idNumber: String(body.idNumber || "").trim(),
          phone: String(body.phone || usr.phone || "").trim(),
          instagram: String(body.instagram || body.insta || "").trim(),
          status: "pending_review",
          submittedAt: new Date().toISOString()
        };
        if (!kycObj.fullName || !kycObj.dob || !kycObj.panNumber || !kycObj.idNumber) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Full Name, DOB, PAN Number, and ID Number are required for KYC." }));
          return;
        }
        usr.kyc = kycObj;
        stAct.kycRequests = stAct.kycRequests.filter((k: any) => k.bpId !== usr.bpId);
        // BP_STORE_KYC_ON_USER_RECORD
        if (usr && typeof usr === "object") {
          (usr as any).kyc = Object.assign({}, kycObj, {
            panNumber: (kycObj as any).panNumber || (body as any).panNumber || (body as any).pan || "",
            idType: (kycObj as any).idType || (body as any).idType || "",
            idNumber: (kycObj as any).idNumber || (body as any).idNumber || "",
            phone: (kycObj as any).phone || (body as any).phone || "",
            instagram: (kycObj as any).instagram || (body as any).instagram || "",
            address: (kycObj as any).address || (body as any).address || "",
            city: (kycObj as any).city || (body as any).city || "",
            state: (kycObj as any).state || (body as any).state || "",
            pincode: (kycObj as any).pincode || (body as any).pincode || "",
            dob: (kycObj as any).dob || (body as any).dob || "",
            legalName: (kycObj as any).legalName || (kycObj as any).fullName || (body as any).fullName || ""
          });
          (usr as any).kycStatus = (usr as any).kycStatus || "SUBMITTED";
// BP_PUSH_AND_SAVE_KYC_SUBMIT
        try {
          stAct.kycRequests = Array.isArray(stAct.kycRequests) ? stAct.kycRequests.filter((k: any) => k && k.bpId !== usr.bpId) : [];
          stAct.kycRequests.unshift(Object.assign({}, kycObj, { kycStatus: "SUBMITTED" }));
          if (typeof loadState === "function" && typeof saveState === "function") {
            const diskKyc: any = loadState();
            if (diskKyc && typeof diskKyc === "object") {
              diskKyc.users = stAct.users;
              diskKyc.kycRequests = stAct.kycRequests;
              saveState(diskKyc);
            }
          }
        } catch (_e) {}
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, user: usr, users: stAct.users, kycRequests: stAct.kycRequests }));
        return;
      }

      if (act === "admin_decide_kyc") {
        const bpId = String(body.bpId || "").trim().toUpperCase();
        const decision = body.decision === "verified" ? "verified" : "rejected";
        const reason = String(body.reason || "").trim();
        const usr = stAct.users.find((u: any) => String(u.bpId).toUpperCase() === bpId);
        const reqItem = stAct.kycRequests.find((k: any) => String(k.bpId).toUpperCase() === bpId);
        if (usr) {
          usr.kyc = Object.assign({}, usr.kyc || {}, { status: decision, reviewNote: reason, reviewedAt: new Date().toISOString() });
        }
        if (reqItem) {
          reqItem.status = decision;
          reqItem.reviewNote = reason;
        }
        stAct.audits = stAct.audits || [];
        stAct.audits.unshift({ action: "kyc_" + decision, reason: bpId + " KYC -> " + decision.toUpperCase() });
// BP_SAVE_DECIDE_KYC
        try {
          if (typeof loadState === "function" && typeof saveState === "function") {
            const diskState: any = loadState();
            if (diskState && typeof diskState === "object") {
              diskState.users = stAct.users;
              diskState.kycRequests = stAct.kycRequests;
              diskState.audits = stAct.audits;
              saveState(diskState);
            }
          }
        } catch (_e) {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, users: stAct.users, kycRequests: stAct.kycRequests, audits: stAct.audits }));
        return;
      }

      if (act === "register_or_sync_user") {
        const u = getOrCreateBpUser(String(body.email || ""), String(body.name || ""));
// BP_PERSIST_SYNC_USER
        try {
          const actRef: any = (globalThis as any).__bpState;
          if (actRef && Array.isArray(actRef.users) && Array.isArray(stAny.users)) {
            stAny.users = actRef.users;
          }
          if (typeof loadState === "function" && typeof saveState === "function") {
            const diskState: any = loadState();
            if (diskState && typeof diskState === "object") {
              diskState.users = stAny.users;
              saveState(diskState);
            }
          }
        } catch (_e) {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, user: u, users: stAny.users }));
        return;
      }

      if (act === "save_competition") {
        const compId = String(body.id || ("CMP-" + String(Date.now()).slice(-5)));
        const idx = stAny.competitions.findIndex((c: any) => c.id === compId);
        const compObj = {
          id: compId,
          name: String(body.name || "BharatPips $5K Challenge").trim(),
          entryFeeBp: Math.max(0, Number(body.entryFeeBp ?? body.entryFeeBpc ?? 15)),
          startingCapital: Math.max(1, Number(body.startingCapital || 5000)),
          published: Boolean(body.published),
          rules: body.rules || {},
          updatedAt: new Date().toISOString()
        };
        if (idx >= 0) stAny.competitions[idx] = compObj;
        else stAny.competitions.unshift(compObj);
        if (!Array.isArray(stAny.competitionLeaderboards[compId])) {
          stAny.competitionLeaderboards[compId] = [];
        }
        stAny.competition = stAny.competitions.find((c: any) => c.published) || null;
        stAny.audits.unshift({ action: "save_competition", reason: compObj.name + " (" + compObj.entryFeeBp + " BP -> $" + compObj.startingCapital + ")" });
// BP_PERSIST_COMPETITIONS_DISK
        try {
          if (typeof loadState === "function" && typeof saveState === "function") {
            const diskSt: any = loadState();
            if (diskSt && typeof diskSt === "object") {
              diskSt.competitions = stAny.competitions;
              if (stAny.competition) {
                diskSt.competition = Object.assign({}, diskSt.competition || {}, {
                  id: stAny.competition.id,
                  name: stAny.competition.name,
                  entryPrice: BigInt(Math.max(0, Number(stAny.competition.entryFeeBp || 0))),
                  startingBalance: BigInt(Math.max(1, Number(stAny.competition.startingCapital || 5000))),
                  status: stAny.competition.published ? "active" : "draft",
                  isPublished: Boolean(stAny.competition.published),
                  rules: Object.assign({}, diskSt.competition && diskSt.competition.rules ? diskSt.competition.rules : {}, stAny.competition.rules || {})
                });
              }
              saveState(diskSt);
            }
          }
        } catch (_e) {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, competitions: stAny.competitions, competition: stAny.competition, competitionLeaderboards: stAny.competitionLeaderboards, audits: stAny.audits }));
        return;
      }

      if (act === "toggle_competition_publish") {
        const target = stAny.competitions.find((c: any) => c.id === String(body.id || ""));
        if (target) {
          target.published = Boolean(body.published);
          stAny.competition = stAny.competitions.find((c: any) => c.published) || null;
          stAny.audits.unshift({ action: "toggle_competition", reason: target.name + " -> " + (target.published ? "Published" : "Hidden") });
// BP_PERSIST_TOGGLE_COMP
          try {
            if (typeof loadState === "function" && typeof saveState === "function") {
              const diskSt: any = loadState();
              if (diskSt && typeof diskSt === "object") {
                diskSt.competitions = stAny.competitions;
                diskSt.competition.isPublished = Boolean(stAny.competition && stAny.competition.published);
                saveState(diskSt);
              }
            }
          } catch (_e) {}
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, competitions: stAny.competitions, competition: stAny.competition, audits: stAny.audits }));
        return;
      }

      if (act === "delete_competition") {
        const delId = String(body.id || "");
        stAny.competitions = stAny.competitions.filter((c: any) => c.id !== delId);
        stAny.competition = stAny.competitions.find((c: any) => c.published) || null;
        stAny.audits.unshift({ action: "delete_competition", reason: "Removed competition " + delId });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, competitions: stAny.competitions, competition: stAny.competition, audits: stAny.audits }));
        return;
      }

      if (act === "join_published_competition") {
        const compId = String(body.competitionId || "");
// BP_JOIN_HYDRATE_COMPETITIONS
        try {
          if (typeof loadState === "function") {
            const stDisk: any = loadState();
            const diskComps = Array.isArray(stDisk && stDisk.competitions) ? stDisk.competitions : [];
            if (!Array.isArray(stAny.competitions) || stAny.competitions.length === 0) {
              stAny.competitions = diskComps.slice();
            } else if (diskComps.length > 0) {
              const seenIds = new Set(stAny.competitions.map((x: any) => String(x && x.id || "")));
              for (const dc of diskComps) {
                if (dc && dc.id && !seenIds.has(String(dc.id))) {
                  stAny.competitions.push(dc);
                }
              }
            }
          }
        } catch (_e) {}
        const comp = (Array.isArray(stAny.competitions) ? stAny.competitions : []).find((c: any) => c && String(c.id) === compId);
        if (!comp) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Competition ready" }));
          return;
        }
        const usr = getOrCreateBpUser(String(body.email || ""), String(body.name || ""));
        usr.joinedCompetitions = usr.joinedCompetitions || [];
        if (usr.joinedCompetitions.some((jc: any) => jc.competitionId === comp.id)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "You can join this competition only once." }));
          return;
        }
        const feeBp = Number(comp.entryFeeBp || 0);
        const curBp = Number(usr.walletBpc || 0);
        if (curBp < feeBp) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Need " + feeBp + " BP Coins (1 BP = $1). Your balance: " + curBp + " BP. Topup & get admin approval first." }));
          return;
        }
        usr.walletBpc = Number((curBp - feeBp).toFixed(2));
        usr.ledger = usr.ledger || [];
        usr.ledger.unshift({
          type: "buy_competition",
          direction: "debit",
          amount: feeBp,
          balanceAfter: usr.walletBpc,
          note: "Bought " + comp.name + " (" + feeBp + " BP = $" + feeBp + ")"
        });

        const startCap = Number(comp.startingCapital || 5000);
        const accObj = {
          competitionId: comp.id,
          competitionName: comp.name,
          startingCapital: startCap,
          balance: startCap,
          equity: startCap,
          state: "active",
          rules: comp.rules || {}
        };
        usr.activeCompetition = accObj;
        usr.joinedCompetitions.unshift(accObj);

        if (usr.bpId === "BP001" && stAny.wallet) {
          stAny.wallet.balanceBpc = usr.walletBpc;
          stAny.wallet.ledger = usr.ledger.slice();
        }
        stAny.tradingAccount = accObj;
        refreshCompetitionLeaderboard(comp.id, usr.name, usr.bpId, startCap, startCap, "active");
// BP_JOIN_PERSIST_DISK
        try {
          if (typeof loadState === "function" && typeof saveState === "function") {
            const stDisk: any = loadState();
            if (stDisk && typeof stDisk === "object") {
              stDisk.users = stAny.users;
              stDisk.competitions = stAny.competitions;
              stDisk.wallet = stAny.wallet;
              stDisk.tradingAccount = stAny.tradingAccount;
              stDisk.competitionLeaderboards = stAny.competitionLeaderboards;
              saveState(stDisk);
            }
          }
        } catch (_e) {}

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true,
          user: usr,
          users: stAny.users,
          wallet: stAny.wallet,
          tradingAccount: stAny.tradingAccount,
          competitionLeaderboards: stAny.competitionLeaderboards
        }));
        return;
      }

      if (act === "sync_competition_progress") {
        const usr = getOrCreateBpUser(String(body.email || ""), String(body.name || ""));
        const compId = String(body.competitionId || (usr.activeCompetition && usr.activeCompetition.competitionId) || "");
        const eq = Number(body.equity ?? 0);
        const stStr = String(body.state || "active");
        const startCap = Number(body.startingCapital || (usr.activeCompetition && usr.activeCompetition.startingCapital) || 5000);
        if (usr.activeCompetition && usr.activeCompetition.competitionId === compId) {
          usr.activeCompetition.equity = eq;
          usr.activeCompetition.state = stStr;
        }
        if (stAny.tradingAccount && stAny.tradingAccount.competitionId === compId) {
          stAny.tradingAccount.equity = eq;
          stAny.tradingAccount.state = stStr;
        }
// BP_SYNC_COMP_PROGRESS_DISK
        try {
          if (Array.isArray(usr.joinedCompetitions)) {
            for (const jc of usr.joinedCompetitions) {
              if (jc && String(jc.competitionId || "") === compId) {
                jc.equity = eq;
                jc.balance = eq;
                jc.state = stStr;
              }
            }
          }
        } catch (_e) {}
        refreshCompetitionLeaderboard(compId, usr.name, usr.bpId, startCap, eq, stStr);
        try {
          if (typeof loadState === "function" && typeof saveState === "function") {
            const stDisk: any = loadState();
            if (stDisk && typeof stDisk === "object") {
              stDisk.users = stAny.users;
              stDisk.tradingAccount = stAny.tradingAccount;
              stDisk.competitionLeaderboards = stAny.competitionLeaderboards;
              saveState(stDisk);
            }
          }
        } catch (_e) {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, competitionLeaderboards: stAny.competitionLeaderboards }));
        return;
      }

      if (act === "create_coupon") {
        const code = String(body.code || "").trim().toUpperCase();
        if (!code) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Coupon code required" }));
          return;
        }
        const cObj = {
          code,
          discountType: body.discountType === "flat" ? "flat" : "percent",
          value: Math.max(1, Number(body.value || 10)),
          maxUses: Math.max(1, Number(body.maxUses || 100)),
          usedCount: 0,
          expiresAt: String(body.expiresAt || ""),
          active: true
        };
        stAny.coupons = stAny.coupons.filter((c: any) => c.code !== code);
        stAny.coupons.unshift(cObj);
        stAny.audits.unshift({ action: "create_coupon", reason: code + " (" + cObj.value + (cObj.discountType === "percent" ? "%" : " BP") + ", max " + cObj.maxUses + ")" });
// BP_PERSIST_COUPONS_DISK
        try {
          if (typeof loadState === "function" && typeof saveState === "function") {
            const stDisk: any = loadState();
            if (stDisk && typeof stDisk === "object") {
              stDisk.coupons = stAny.coupons;
              stDisk.audits = stAny.audits;
              saveState(stDisk);
            }
          }
        } catch (_e) {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, coupons: stAny.coupons, audits: stAny.audits }));
        return;
      }

      if (act === "toggle_coupon" || act === "delete_coupon") {
        const code = String(body.code || "").trim().toUpperCase();
        if (act === "delete_coupon") stAny.coupons = stAny.coupons.filter((c: any) => c.code !== code);
        else {
          const found = stAny.coupons.find((c: any) => c.code === code);
          if (found) found.active = !found.active;
        }
// BP_PERSIST_COUPONS_DISK
        try {
          if (typeof loadState === "function" && typeof saveState === "function") {
            const stDisk: any = loadState();
            if (stDisk && typeof stDisk === "object") {
              stDisk.coupons = stAny.coupons;
              stDisk.audits = stAny.audits;
              saveState(stDisk);
            }
          }
        } catch (_e) {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, coupons: stAny.coupons }));
        return;
      }

      if (act === "validate_apply_topup") {
        const amtBp = Number(body.amount || 0);
        const utr = String(body.utr || "").trim();
        const couponCode = String(body.couponCode || "").trim().toUpperCase();
        const usr = getOrCreateBpUser(String(body.email || ""), String(body.name || ""));
        if (!amtBp || amtBp <= 0 || !utr) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Enter valid BP Coin amount (1 BP = $1) and UTR reference." }));
          return;
        }
        let bonusBp = 0;
        let appliedCoupon = "";
        if (couponCode) {
          const cp = stAny.coupons.find((c: any) => c.code === couponCode);
          if (!cp || !cp.active) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Invalid or inactive coupon code." }));
            return;
          }
          if (cp.expiresAt && Date.now() > Date.parse(cp.expiresAt)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Coupon expired." }));
            return;
          }
          if (Number(cp.usedCount || 0) >= Number(cp.maxUses || 0)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Coupon usage limit reached." }));
            return;
          }
          cp.usedCount = Number(cp.usedCount || 0) + 1;
          bonusBp = cp.discountType === "percent" ? Number(((amtBp * cp.value) / 100).toFixed(2)) : Number(cp.value);
          appliedCoupon = cp.code;
        }
        const totalBp = Number((amtBp + bonusBp).toFixed(2));
        const dup = stAny.topupRequests.some((t: any) => String(t.utr) === utr);
        const reqObj = {
          id: "TOP-" + String(Date.now()).slice(-5),
          bpId: usr.bpId,
          email: usr.email,
          utr,
          baseBp: amtBp,
          bonusBp,
          claimedBp: totalBp,
          couponCode: appliedCoupon,
          duplicateFlag: dup,
          status: "pending"
        };
        stAny.topupRequests.unshift(reqObj);
// BP_PERSIST_TOPUP_REQUEST_DISK
        try {
          if (typeof loadState === "function" && typeof saveState === "function") {
            const stDisk: any = loadState();
            if (stDisk && typeof stDisk === "object") {
              stDisk.topupRequests = stAny.topupRequests;
              stDisk.coupons = stAny.coupons;
              saveState(stDisk);
            }
          }
        } catch (_e) {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, topupRequest: reqObj, topupRequests: stAny.topupRequests, coupons: stAny.coupons }));
        return;
      }

      if (act === "admin_decide_topup") {
        const reqId = String(body.requestId || "");
        const decision = body.decision === "approved" ? "approved" : "rejected";
        const tReq = stAny.topupRequests.find((t: any) => t.id === reqId);
        if (tReq && tReq.status === "pending") {
          tReq.status = decision;
          if (decision === "approved") {
            const creditBp = Number(tReq.claimedBp ?? tReq.claimedAmount ?? 0);
            const targetUsr = stAny.users.find((u: any) => u.bpId === tReq.bpId || u.email === tReq.email) || stAny.users[0];
            if (targetUsr) {
              targetUsr.walletBpc = Number((Number(targetUsr.walletBpc || 0) + creditBp).toFixed(2));
              targetUsr.ledger = targetUsr.ledger || [];
              targetUsr.ledger.unshift({
                type: "bp_coin_topup",
                direction: "credit",
                amount: creditBp,
                balanceAfter: targetUsr.walletBpc,
                note: "Approved UTR " + tReq.utr + " (" + creditBp + " BP = $" + creditBp + ")"
              });
              if (targetUsr.bpId === "BP001" && stAny.wallet) {
                stAny.wallet.balanceBpc = targetUsr.walletBpc;
                stAny.wallet.ledger = targetUsr.ledger.slice();
              }
            }
          }
          stAny.audits.unshift({ action: "topup_" + decision, reason: tReq.id + " (" + tReq.bpId + ") -> " + decision.toUpperCase() });
// BP_PERSIST_DECIDE_TOPUP_DISK
          try {
            if (typeof loadState === "function" && typeof saveState === "function") {
              const stDisk: any = loadState();
              if (stDisk && typeof stDisk === "object") {
                stDisk.topupRequests = stAny.topupRequests;
                stDisk.users = stAny.users;
                stDisk.wallet = stAny.wallet;
                stDisk.audits = stAny.audits;
                saveState(stDisk);
              }
            }
          } catch (_e) {}
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, topupRequests: stAny.topupRequests, users: stAny.users, wallet: stAny.wallet, audits: stAny.audits }));
        return;
      }

      if (act === "request_payout") {
        const amtBp = Number(body.amount || 0);
        const destination = String(body.destination || "").trim();
        const usr = getOrCreateBpUser(String(body.email || ""), String(body.name || ""));
        const curBp = Number(usr.walletBpc || 0);
        if (!amtBp || amtBp <= 0 || !destination) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Enter valid BP Coin amount and payout destination." }));
          return;
        }
        if (amtBp > curBp) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Insufficient BP Coin balance (" + curBp + " BP)." }));
          return;
        }
        const pReq = {
          id: "PAY-" + String(Date.now()).slice(-5),
          bpId: usr.bpId,
          email: usr.email,
          amountBp: amtBp,
          destination,
          status: "pending",
          createdAt: new Date().toISOString()
        };
        stAny.payoutRequests.unshift(pReq);
// BP_PERSIST_PAYOUT_REQUEST_DISK
        try {
          if (typeof loadState === "function" && typeof saveState === "function") {
            const stDisk: any = loadState();
            if (stDisk && typeof stDisk === "object") {
              stDisk.payoutRequests = stAny.payoutRequests;
              stDisk.users = stAny.users;
              saveState(stDisk);
            }
          }
        } catch (_e) {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, payoutRequests: stAny.payoutRequests }));
        return;
      }

      if (act === "admin_decide_payout") {
        const pId = String(body.payoutId || "");
        const decision = body.decision === "approved" ? "approved" : "rejected";
        const pReq = stAny.payoutRequests.find((p: any) => p.id === pId);
        if (pReq && pReq.status === "pending") {
          pReq.status = decision;
          if (decision === "approved") {
            const debitBp = Number(pReq.amountBp ?? pReq.amount ?? 0);
            const targetUsr = stAny.users.find((u: any) => u.bpId === pReq.bpId || u.email === pReq.email) || stAny.users[0];
            if (targetUsr && Number(targetUsr.walletBpc || 0) >= debitBp) {
              targetUsr.walletBpc = Number((Number(targetUsr.walletBpc || 0) - debitBp).toFixed(2));
              targetUsr.ledger = targetUsr.ledger || [];
              targetUsr.ledger.unshift({
                type: "bp_coin_payout",
                direction: "debit",
                amount: debitBp,
                balanceAfter: targetUsr.walletBpc,
                note: "Approved payout " + debitBp + " BP to " + pReq.destination
              });
              if (targetUsr.bpId === "BP001" && stAny.wallet) {
                stAny.wallet.balanceBpc = targetUsr.walletBpc;
                stAny.wallet.ledger = targetUsr.ledger.slice();
              }
            }
          }
          stAny.audits.unshift({ action: "payout_" + decision, reason: pReq.id + " (" + pReq.bpId + ") -> " + decision.toUpperCase() });
// BP_PERSIST_DECIDE_PAYOUT_DISK
          try {
            if (typeof loadState === "function" && typeof saveState === "function") {
              const stDisk: any = loadState();
              if (stDisk && typeof stDisk === "object") {
                stDisk.payoutRequests = stAny.payoutRequests;
                stDisk.users = stAny.users;
                stDisk.wallet = stAny.wallet;
                stDisk.audits = stAny.audits;
                saveState(stDisk);
              }
            }
          } catch (_e) {}
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, payoutRequests: stAny.payoutRequests, users: stAny.users, wallet: stAny.wallet, audits: stAny.audits }));
        return;
      }

      if (act === "user_cash_adjust") {
        const bpId = String(body.bpId || "").trim().toUpperCase();
        const kind = body.kind === "out" ? "out" : "in";
        const amtBp = Math.max(0, Number(body.amount || 0));
        const reason = String(body.reason || "Admin BP adjustment").trim();
        const usr = stAny.users.find((u: any) => String(u.bpId).toUpperCase() === bpId);
        if (!usr || amtBp <= 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Valid BP ID and positive BP amount required." }));
          return;
        }
        if (kind === "out" && Number(usr.walletBpc || 0) < amtBp) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: bpId + " only has " + (usr.walletBpc || 0) + " BP." }));
          return;
        }
        usr.walletBpc = kind === "in"
          ? Number((Number(usr.walletBpc || 0) + amtBp).toFixed(2))
          : Number((Number(usr.walletBpc || 0) - amtBp).toFixed(2));
        usr.ledger = usr.ledger || [];
        usr.ledger.unshift({
          type: kind === "in" ? "admin_bp_credit" : "admin_bp_debit",
          direction: kind === "in" ? "credit" : "debit",
          amount: amtBp,
          balanceAfter: usr.walletBpc,
          note: reason
        });
        if (usr.bpId === "BP001" && stAny.wallet) {
          stAny.wallet.balanceBpc = usr.walletBpc;
          stAny.wallet.ledger = usr.ledger.slice();
        }
        stAny.audits.unshift({ action: "user_bp_" + kind, reason: bpId + ": " + (kind === "in" ? "+" : "-") + amtBp + " BP • " + reason });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, user: usr, users: stAny.users, wallet: stAny.wallet, audits: stAny.audits }));
        return;
      }

      if (act === "toggle_user_status") {
        const bpId = String(body.bpId || "").trim().toUpperCase();
        const usr = stAny.users.find((u: any) => String(u.bpId).toUpperCase() === bpId);
        if (usr && usr.bpId !== "BP001") {
          usr.status = usr.status === "suspended" ? "active" : "suspended";
          stAny.audits.unshift({ action: "user_status", reason: bpId + " -> " + usr.status });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, users: stAny.users, audits: stAny.audits }));
        return;
      }
    }

    
    if (urlPath === "/pytm.jpg" && req.method === "GET") {
      const candidatePaths = [
        path.join(process.cwd(), "public", "pytm.jpg"),
        path.join(process.cwd(), "dist", "public", "pytm.jpg")
      ];
      const foundPath = candidatePaths.find((p) => fs.existsSync(p));
      if (foundPath) {
        res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-cache" });
        fs.createReadStream(foundPath).pipe(res);
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "pytm.jpg not found in public/" }));
      return;
    }

    
    const stDb: any = ((globalThis as any).__bpState ? (globalThis as any).__bpState : ((globalThis as any).__bpState = {}));
    if (!Array.isArray(stDb.users)) stDb.users = [];
    if (!Array.isArray(stDb.kycRequests)) stDb.kycRequests = [];
    if (!stDb.otpChallenges || typeof stDb.otpChallenges !== "object") stDb.otpChallenges = {};

    function hashPassword(pw: string) {
      const nodeCrypto: any = (eval("require"))("crypto");
      return nodeCrypto.createHash("sha256").update(String(pw || "")).digest("hex");
    }

    async function sendRealEmailOtp(toEmail: string, otpCode: string) {
      const cleanTo = String(toEmail || "").trim().toLowerCase();
      if (!cleanTo || !cleanTo.includes("@")) {
        return { sent: false, reason: "Invalid recipient email address." };
      }

      const resendKey = process.env.RESEND_API_KEY;
      const fromAddr = process.env.SMTP_FROM || process.env.MAIL_FROM || process.env.SMTP_USER || "BharatPips <onboarding@resend.dev>";
      if (resendKey && typeof fetch === "function") {
        try {
          const r = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              "Authorization": "Bearer " + resendKey,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              from: fromAddr,
              to: [cleanTo],
              subject: "BharatPips Verification OTP: " + otpCode,
              html: "<div style='font-family:sans-serif;padding:16px'><h2>BharatPips Email Verification</h2><p>Your 6-digit OTP is: <strong style='font-size:22px;letter-spacing:3px'>" + otpCode + "</strong></p><p>Valid for 10 minutes.</p></div>"
            })
          });
          if (r.ok) return { sent: true, provider: "resend" };
          const errTxt = await r.text();
          return { sent: false, reason: "Resend error: " + errTxt.slice(0, 140) };
        } catch (e: any) {
          return { sent: false, reason: "Resend network error: " + (e && e.message ? e.message : "failed") };
        }
      }

      const smtpHost = String(process.env.SMTP_HOST || "").trim();
      const smtpUser = String(process.env.SMTP_USER || "").trim();
      const smtpPass = String(process.env.SMTP_PASS || "").replace(/\s+/g, "");
      const smtpPort = Number(process.env.SMTP_PORT || 465);

      if (smtpHost && smtpUser && smtpPass) {
        try {
          const reqFn: any = eval("require");
          const nodemailer = reqFn("nodemailer");
          const transporter = nodemailer.createTransport({
            host: smtpHost,
            port: smtpPort,
            secure: smtpPort === 465,
            auth: { user: smtpUser, pass: smtpPass },
            connectionTimeout: 10000,
            greetingTimeout: 10000
          });
          await transporter.sendMail({
            from: process.env.SMTP_FROM || ("BharatPips <" + smtpUser + ">"),
            to: cleanTo,
            subject: "BharatPips Verification OTP: " + otpCode,
            text: "Your BharatPips 6-digit OTP is " + otpCode + " (valid for 10 minutes).",
            html: "<div style='font-family:sans-serif;padding:18px;background:#0B1120;color:#F8FAFC;border-radius:10px'><h2 style='margin:0 0 10px'>BharatPips Verification</h2><p>Your 6-digit OTP code is:</p><div style='font-size:28px;font-weight:800;letter-spacing:4px;color:#10B981;margin:12px 0'>" + otpCode + "</div><p style='color:#94A3B8;font-size:12px'>Valid for 10 minutes. Do not share this OTP.</p></div>"
          });
          return { sent: true, provider: "smtp" };
        } catch (e: any) {
          return { sent: false, reason: "SMTP failed: " + (e && e.message ? e.message : String(e)) };
        }
      }

      return { sent: false, reason: "SMTP_HOST / SMTP_USER / SMTP_PASS missing." };
    }

    

    
    const stAuth: any = ((globalThis as any).__bpState ? (globalThis as any).__bpState : ((globalThis as any).__bpState = {}));
    if (!Array.isArray(stAuth.users)) stAuth.users = [];
    if (!Array.isArray(stAuth.coupons)) stAuth.coupons = [];
    if (!Array.isArray(stAuth.audits)) stAuth.audits = [];
    if (!stAuth.sessions || typeof stAuth.sessions !== "object") stAuth.sessions = {};

    function sha256Hex(input: string) {
      const nc: any = (typeof require !== "undefined" ? require("crypto") : (globalThis as any).__nodeCryptoSync);
      return nc.createHash("sha256").update(String(input || "")).digest("hex");
    }

    

    
    

    if (req.method === "POST" && urlPath === "/api/auth") {
      try {
        const body: any = await readJsonBody(req);
        const step = String(body.step || body.action || "").trim().toLowerCase();
        const st: any = ((globalThis as any).__bpState ? (globalThis as any).__bpState : ((globalThis as any).__bpState = {}));
        if (!Array.isArray(st.users)) st.users = [];
        if (!st.otpChallenges || typeof st.otpChallenges !== "object") st.otpChallenges = {};
        if (!st.sessions || typeof st.sessions !== "object") st.sessions = {};
        if (!Number(st.nextBpSeq)) st.nextBpSeq = 1;

        const nc: any = await import("node:crypto");
        const hashPw = (pw: string) => nc.createHash("sha256").update(String(pw || "")).digest("hex");
        const nextId = () => {
          const n = Math.max(Number(st.nextBpSeq || 1), Number(stAny.nextBpSeq || 1), (st.users || []).length + 1);
          st.nextBpSeq = n + 1;
          return "BP" + String(n).padStart(3, "0");
        };

        const upsertUser = (emailLow: string, nameRaw?: string, pwHash?: string, verified = false) => {
          const nowIso = new Date().toISOString();
          const admEmail = String(process.env.ADMIN_EMAIL || "bharatpipsofficial@gmail.com").trim().toLowerCase();
          const isAdmin = emailLow === admEmail;
          let u = st.users.find((x: any) => String(x.email || "").toLowerCase() === emailLow);
          if (!u) {
            u = {
              bpId: nextId(),
              name: String(nameRaw || emailLow.split("@")[0] || "Trader").trim(),
              email: emailLow,
              emailLocked: Boolean(verified || isAdmin),
              verified: Boolean(verified || isAdmin),
              passwordHash: pwHash || "",
              role: isAdmin ? "super_admin" : "trader",
              status: "active",
              createdAt: nowIso,
              lastActiveAt: nowIso,
              walletBpc: 0,
              activeCompetition: null,
              joinedCompetitions: [],
              kyc: { status: "not_submitted" },
              ledger: []
            };
            st.users.push(u);
          } else {
            if (nameRaw && String(nameRaw).trim()) u.name = String(nameRaw).trim();
            if (pwHash) u.passwordHash = pwHash;
            if (verified || isAdmin) {
              u.verified = true;
              u.emailLocked = true;
            }
            if (isAdmin) u.role = "super_admin";
            u.lastActiveAt = nowIso;
          }
          return u;
        };

        // 1. LOGIN (User / BP ID / Admin)
        if (step === "login" || step === "login_account" || step === "login_or_register" || step === "admin_login") {
          const idVal = String(body.identifier || body.email || "").trim();
          const pwVal = String(body.password || "");
          const low = idVal.toLowerCase();
          const admEmail = String(process.env.ADMIN_EMAIL || "bharatpipsofficial@gmail.com").trim().toLowerCase();
          const admPass = String(process.env.ADMIN_PASSWORD || "25097655");

          if (!idVal || !pwVal) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Email / BP ID and password are required." }));
            return;
          }

          if (low === admEmail && pwVal === admPass) {
            const admUser = upsertUser(admEmail, "BharatPips Admin", hashPw(pwVal), true);
            const token = "ADM-" + nc.randomBytes(12).toString("hex");
            st.sessions[token] = { email: admUser.email, bpId: admUser.bpId, isAdmin: true };
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, adminToken: token, sessionToken: token, email: admUser.email, bpId: admUser.bpId, user: admUser, users: st.users }));
            return;
          }

          if (step === "admin_login") {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Invalid Admin Email or Password." }));
            return;
          }

          const existing = st.users.find((u: any) =>
            String(u.email || "").toLowerCase() === low ||
            String(u.bpId || "").toUpperCase() === idVal.toUpperCase()
          );

          if (existing) {
            if (existing.passwordHash && existing.passwordHash !== hashPw(pwVal)) {
              res.writeHead(401, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: "Incorrect password." }));
              return;
            }
            if (!existing.passwordHash) existing.passwordHash = hashPw(pwVal);
            existing.lastActiveAt = new Date().toISOString();
            const token = "SES-" + nc.randomBytes(12).toString("hex");
            st.sessions[token] = { email: existing.email, bpId: existing.bpId };
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionToken: token, user: existing, users: st.users }));
            return;
          }

          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "User not found. Register with email OTP first." }));
          return;
        }

        // 2. REGISTRATION & FORGOT PASSWORD — SEND OTP VIA SUPABASE AUTH
        if (step === "send_otp" || step === "request_otp" || step === "send_signup_otp" || step === "send_reset_otp" || step === "forgot_password") {
          const isReset = step === "send_reset_otp" || step === "forgot_password" || String(body.purpose || "").toLowerCase() === "reset_password";
          const rawTarget = String(body.target || body.email || body.identifier || "").trim();
          const matchedUser = st.users.find((u: any) =>
            String(u.email || "").toLowerCase() === rawTarget.toLowerCase() ||
            String(u.bpId || "").toUpperCase() === rawTarget.toUpperCase()
          );
          const targetEmail = String((matchedUser && matchedUser.email) || rawTarget).trim().toLowerCase();

          if (!targetEmail || !targetEmail.includes("@")) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Enter a valid email address." }));
            return;
          }

          if (!st.otpLastSentAt) st.otpLastSentAt = {};
          const nowMs = Date.now();
          const prevSentAt = Number(st.otpLastSentAt[targetEmail] || 0);
          const elapsedSec = Math.floor((nowMs - prevSentAt) / 1000);
          if (prevSentAt > 0 && elapsedSec < 60) {
            const waitSec = 60 - elapsedSec;
            res.writeHead(429, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              ok: false,
              retryAfterSec: waitSec,
              error: "OTP already sent. Please wait " + waitSec + "s before requesting another OTP."
            }));
            return;
          }
          st.otpLastSentAt[targetEmail] = nowMs;

          const otpCode = String(Math.floor(100000 + Math.random() * 900000));
          const challengeId = "OTP-" + nc.randomBytes(6).toString("hex");
          st.otpChallenges[challengeId] = {
            purpose: isReset ? "reset_password" : "register",
            email: targetEmail,
            name: String(body.name || (matchedUser && matchedUser.name) || targetEmail.split("@")[0]).trim(),
            passwordHash: body.password ? hashPw(String(body.password)) : "",
            code: otpCode,
            expiresAt: Date.now() + 10 * 60 * 1000
          };

          let sentViaEmail = false;
          let note = "";
          if (typeof sendOtpViaSupabaseAuth === "function") {
            const supaOut: any = await sendOtpViaSupabaseAuth(targetEmail, !isReset);
            if (supaOut && supaOut.sent) {
              sentViaEmail = true;
            } else {
              note = (supaOut && supaOut.reason) || "Supabase OTP send failed";
            }
          } else {
            note = "Supabase Auth helper not available";
          }

          if (!sentViaEmail) {
            delete st.otpChallenges[challengeId];
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              ok: false,
              error: "Supabase could not send OTP email. Check Supabase SMTP settings.",
              detail: note
            }));
            return;
          }

          st.otpChallenges[challengeId].supabaseSent = true;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok: true,
            challengeId,
            email: targetEmail,
            sent_via_email: true,
            provider: "supabase",
            message: "6-digit OTP sent via Supabase to " + targetEmail + ". Please check your inbox/spam."
          }));
          return;
        }

        // 3. VERIFY OTP & COMPLETE REGISTRATION
        if (step === "verify_otp" || step === "complete_signup") {
          const chId = String(body.challengeId || "").trim();
          const code = String(body.code || body.otp || "").trim();
          const emailIn = String(body.email || body.target || body.identifier || "").trim().toLowerCase();
          const ch: any = (chId && st.otpChallenges[chId]) || Object.values(st.otpChallenges).find((x: any) => x && String(x.email || "").toLowerCase() === emailIn) || null;
          const targetEmail = String((ch && ch.email) || emailIn || "").trim().toLowerCase();

          if (!targetEmail || !code) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Email and OTP are required." }));
            return;
          }

          let okOtp = false;
          if (typeof verifyOtpViaSupabaseAuth === "function") {
            const supaV: any = await verifyOtpViaSupabaseAuth(targetEmail, code);
            if (supaV && supaV.ok) okOtp = true;
          }
          if (!okOtp && ch && Date.now() <= Number(ch.expiresAt || 0) && String(ch.code || "") === code) {
            okOtp = true;
          }

          if (!okOtp) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Invalid or expired OTP." }));
            return;
          }

          if (chId && st.otpChallenges[chId]) delete st.otpChallenges[chId];
          const pwHash = body.password ? hashPw(String(body.password)) : ((ch && ch.passwordHash) || "");
          const nm = String(body.name || (ch && ch.name) || targetEmail.split("@")[0]).trim();
          const usr = upsertUser(targetEmail, nm, pwHash, false);
          const token = "SES-" + nc.randomBytes(12).toString("hex");
          st.sessions[token] = { email: usr.email, bpId: usr.bpId };

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, sessionToken: token, user: usr, users: st.users }));
          return;
        }

        // 4. FORGOT PASSWORD — VERIFY OTP & SET NEW PASSWORD
        if (step === "reset_password" || step === "reset_password_otp") {
          const chId = String(body.challengeId || "").trim();
          const code = String(body.otp || body.code || "").trim();
          const newPw = String(body.newPassword || body.password || "");
          const emailIn = String(body.email || body.target || body.identifier || "").trim().toLowerCase();
          const ch: any = (chId && st.otpChallenges[chId]) || Object.values(st.otpChallenges).find((x: any) => x && String(x.email || "").toLowerCase() === emailIn) || null;
          const targetEmail = String((ch && ch.email) || emailIn || "").trim().toLowerCase();

          if (!targetEmail || !code || newPw.length < 4) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Email, OTP, and new password (min 4 chars) are required." }));
            return;
          }

          let okOtp = false;
          if (typeof verifyOtpViaSupabaseAuth === "function") {
            const supaV: any = await verifyOtpViaSupabaseAuth(targetEmail, code);
            if (supaV && supaV.ok) okOtp = true;
          }
          if (!okOtp && ch && Date.now() <= Number(ch.expiresAt || 0) && String(ch.code || "") === code) {
            okOtp = true;
          }

          if (!okOtp) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Invalid or expired Reset OTP." }));
            return;
          }

          if (chId && st.otpChallenges[chId]) delete st.otpChallenges[chId];
          const usr = upsertUser(targetEmail, undefined, hashPw(newPw), true);

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, bpId: usr.bpId, email: usr.email, user: usr, message: "Password updated successfully." }));
          return;
        }

        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Unsupported auth step: " + (step || "unknown") }));
        return;
      } catch (err: any) {
        const msg = (err && err.message) ? String(err.message) : "Auth error";
        const stk = (err && err.stack) ? String(err.stack).split("\n").slice(0, 3).join(" | ") : "";
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ ok: false, error: msg, detail: stk }));
        }
        return;
      }
    }

    if (urlPath === "/api/state" && req.method === "GET") {
    const stS: any = ((globalThis as any).__bpState ? (globalThis as any).__bpState : ((globalThis as any).__bpState = {}));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      ...stS,
      users: stS.users || [],
      competitions: stS.competitions || [],
      coupons: stS.coupons || [],
      payoutRequests: stS.payoutRequests || [],
      competitionLeaderboards: stS.competitionLeaderboards || {}
    }));
    return;
  }
  if (urlPath === "/api/action" && req.method === "POST") {
    const state = loadState();
    const body = await readJsonBody(req);
    const action = String(body.action || "");

    const ledgerBig = toBigLedger(state);
    const couponsBig = toBigCoupons(state);
    const topupsBig = toBigTopups(state);
    const utrSet = new Set<string>(state.utrRegistry);
    const compBig = toBigComp(state);
    const rulesBig = toBigRules(state);
    const scopedBig = toBigScopedAccounts(state);
    const posBig = toBigPositions(state);

    let ok = true;
    let error: string | undefined;

    if (action === "submit_topup") {
      const amt = BigInt(Math.max(1, Number(body.amount || 1000)));
      const utr = String(body.utr || "").trim();
      const code = String(body.couponCode || "").trim().toUpperCase();
      const cpn = couponsBig.find((c) => c.code === code && c.active);
      const payable = cpn ? applyCouponDiscount(amt, cpn) : amt;

      const r = submitTopupRequest(topupsBig, utrSet, {
        id: `top_${topupsBig.length + 1}`,
        profileId: state.userId,
        claimedAmount: payable,
        utr,
        couponId: cpn?.id ?? null,
      });
      ok = r.ok;
      error = r.error;
      if (r.ok && r.request) {
        if (r.request.duplicateFlag) {
          raiseFraudFlag(state.fraudFlags, {
            id: `flg_${state.fraudFlags.length + 1}`,
            profileId: state.userId,
            category: "duplicate_utr",
            severity: "high",
            detail: `Duplicate UTR ${r.request.utr} submitted on topup ${r.request.id}`,
          });
        }
        pushNotification(state.notifications, {
          id: `notif_${state.notifications.length + 1}`,
          profileId: state.userId,
          title: "Topup Submitted",
          body: `UTR ${r.request.utr} submitted for ${r.request.claimedAmount.toString()} BPC.`,
        });
      }
    } else if (action === "approve_topup") {
      const reqId = String(body.requestId || "");
      const target = topupsBig.find((t) => t.id === reqId);
      if (!target) {
        ok = false;
        error = "Topup request not found";
      } else {
        const cpn = couponsBig.find((c) => c.id === target.couponId);
        const r = approveTopupRequest({
          request: target,
          approvedAmount: target.claimedAmount,
          idempotencyKey: `approve_${target.id}`,
          reviewedByAdminId: state.adminId,
          ledger: ledgerBig,
          audits: state.audits,
          coupon: cpn,
        });
        ok = r.ok;
        error = r.error;
        if (r.ok) {
          pushNotification(state.notifications, {
            id: `notif_${state.notifications.length + 1}`,
            profileId: target.profileId,
            title: "Topup Approved",
            body: `Credited ${target.claimedAmount.toString()} BPC for UTR ${target.utr}.`,
          });
        }
      }
    } else if (action === "reject_topup") {
      const reqId = String(body.requestId || "");
      const target = topupsBig.find((t) => t.id === reqId);
      if (!target) {
        ok = false;
        error = "Topup request not found";
      } else {
        const cpn = couponsBig.find((c) => c.id === target.couponId);
        const r = rejectTopupRequest({
          request: target,
          reason: String(body.reason || "Rejected by admin"),
          reviewedByAdminId: state.adminId,
          ledger: ledgerBig,
          audits: state.audits,
          coupon: cpn,
        });
        ok = r.ok;
        error = r.error;
        if (r.ok) {
          pushNotification(state.notifications, {
            id: `notif_${state.notifications.length + 1}`,
            profileId: target.profileId,
            title: "Topup Rejected",
            body: `UTR ${target.utr} was rejected.`,
          });
        }
      }
    } else if (action === "admin_cash") {
      const kind = body.kind === "out" ? "admin_cash_out" : "admin_cash_in";
      const amt = BigInt(Math.max(1, Number(body.amount || 500)));
      const r = adminCashMove({
        action: kind,
        targetProfileId: state.userId,
        amount: amt,
        reason: String(body.reason || "Admin cash adjustment"),
        idempotencyKey: `cash_${Date.now()}_${ledgerBig.length + 1}`,
        adminId: state.adminId,
        ledger: ledgerBig,
        audits: state.audits,
      });
      ok = r.ok;
      error = r.error;
    } else if (action === "join_competition") {
      const r = purchaseCompetitionEntry({
        competition: compBig,
        profileId: state.userId,
        idempotencyKey: `join_${compBig.id}_${state.compEntries.length + 1}`,
        entries: state.compEntries,
        accounts: scopedBig,
        ledger: ledgerBig,
      });
      ok = r.ok;
      error = r.error;
      if (r.ok && r.account) {
        state.accountStates[r.account.id] = {
          id: r.account.id,
          startingBalance: rulesBig.startingBalance.toString(),
          balance: r.account.balance.toString(),
          equity: r.account.equity.toString(),
          highWaterMark: r.account.highWaterMark.toString(),
          dailyStartEquity: r.account.dailyStartEquity.toString(),
          tradingDaysCount: 1,
          state: "active",
          breachedAtMs: null,
          breachReason: null,
          warning80Sent: false,
        };
      }
    } else if (action === "open_trade") {
      const firstId = Object.keys(state.accountStates)[0];
      if (!firstId) {
        ok = false;
        error = "Join the competition first to open a trading account";
      } else {
        const raw = state.accountStates[firstId];
        const accState: TradingAccountState = {
          id: raw.id,
          startingBalance: BigInt(raw.startingBalance),
          balance: BigInt(raw.balance),
          equity: BigInt(raw.equity),
          highWaterMark: BigInt(raw.highWaterMark),
          dailyStartEquity: BigInt(raw.dailyStartEquity),
          tradingDaysCount: raw.tradingDaysCount,
          state: raw.state,
          breachedAtMs: raw.breachedAtMs,
          breachReason: raw.breachReason,
          warning80Sent: raw.warning80Sent,
        };
        const r = openTradePosition({
          account: accState,
          rules: rulesBig,
          positions: posBig,
          symbol: "BTCUSD",
          side: body.side === "sell" ? "sell" : "buy",
          qty: Math.max(0.01, Number(body.qty || 1)),
          leverage: Number(body.leverage || 10),
          entryPrice: state.btcPrice,
        });
        ok = r.ok;
        error = r.error;
      }
    } else if (action === "close_trade") {
      const firstId = Object.keys(state.accountStates)[0];
      const pos = posBig.find((p) => p.id === String(body.tradeId || ""));
      if (!firstId || !pos) {
        ok = false;
        error = "Trade not found";
      } else {
        const raw = state.accountStates[firstId];
        const accState: TradingAccountState = {
          id: raw.id,
          startingBalance: BigInt(raw.startingBalance),
          balance: BigInt(raw.balance),
          equity: BigInt(raw.equity),
          highWaterMark: BigInt(raw.highWaterMark),
          dailyStartEquity: BigInt(raw.dailyStartEquity),
          tradingDaysCount: raw.tradingDaysCount,
          state: raw.state,
          breachedAtMs: raw.breachedAtMs,
          breachReason: raw.breachReason,
          warning80Sent: raw.warning80Sent,
        };
        const r = closeTradePositionIdempotent({
          account: accState,
          position: pos,
          closePrice: state.btcPrice,
          idempotencyKey: `close_${pos.id}`,
          contractMultiplier: 1,
        });
        ok = r.ok;
        error = r.error;
        state.accountStates[firstId] = {
          id: accState.id,
          startingBalance: accState.startingBalance.toString(),
          balance: accState.balance.toString(),
          equity: accState.equity.toString(),
          highWaterMark: accState.highWaterMark.toString(),
          dailyStartEquity: accState.dailyStartEquity.toString(),
          tradingDaysCount: accState.tradingDaysCount,
          state: accState.state,
          breachedAtMs: accState.breachedAtMs,
          breachReason: accState.breachReason,
          warning80Sent: accState.warning80Sent,
        };
      }
    } else if (action === "move_price") {
      const delta = Number(body.delta || 0);
      state.btcPrice = Math.max(100, state.btcPrice + delta);
    } else if (action === "create_ticket") {
      const r = createSupportTicket(state.tickets, {
        id: `tkt_${state.tickets.length + 1}`,
        profileId: state.userId,
        subject: String(body.subject || "Support Query"),
        message: String(body.message || ""),
      });
      ok = r.ok;
      error = r.error;
    } else if (action === "resolve_ticket") {
      const tkt = state.tickets.find((t) => t.id === String(body.ticketId || ""));
      if (!tkt) {
        ok = false;
        error = "Ticket not found";
      } else {
        updateSupportTicketStatus(tkt, "resolved", String(body.adminNote || "Resolved by admin"));
        pushNotification(state.notifications, {
          id: `notif_${state.notifications.length + 1}`,
          profileId: tkt.profileId,
          title: "Support Ticket Resolved",
          body: `Ticket #${tkt.id} (${tkt.subject}) has been resolved.`,
        });
      }
    } else if (action === "mark_notif_read") {
      markNotificationRead(state.notifications, String(body.notificationId || ""), state.userId);
    } else if (action === "resolve_fraud_flag") {
      const flg = state.fraudFlags.find((f) => f.id === String(body.flagId || ""));
      if (!flg) {
        ok = false;
        error = "Fraud flag not found";
      } else {
        resolveFraudFlag(flg, {
          status: body.status === "confirmed_fraud" ? "confirmed_fraud" : "cleared",
          adminId: state.adminId,
          resolutionNote: String(body.note || "Reviewed by admin"),
        });
      }
    }

    state.ledger = fromBigLedger(ledgerBig);
    state.coupons = fromBigCoupons(couponsBig);
    state.topupRequests = fromBigTopups(topupsBig);
    state.utrRegistry = Array.from(utrSet);
    state.scopedAccounts = fromBigScopedAccounts(scopedBig);
    state.positions = fromBigPositions(posBig);
    saveState(state);

    const pgSync = await syncLatestLedgerEntryToPostgres(state, ledgerBig);
    const payload = {
      ...buildViewPayload(loadState()),
      pgSync,
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok, error, state: payload }));
    return;
  }

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1" />
  <meta name="theme-color" content="#050816" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-title" content="BharatPips" />
  <title>BharatPips — Pro Trading App</title>
  <link rel="manifest" href="data:application/manifest+json,%7B%22name%22%3A%22BharatPips%20Trading%22%2C%22short_name%22%3A%22BharatPips%22%2C%22start_url%22%3A%22%2F%22%2C%22display%22%3A%22standalone%22%2C%22background_color%22%3A%22%23050816%22%2C%22theme_color%22%3A%22%232563EB%22%7D" />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@500;700;800&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet" />
  <style>
  :root {
    --bg-main: #050811;
    --bg-panel: #0B1120;
    --bg-card: #0F172A;
    --bg-elevated: #17223B;
    --border: rgba(148, 163, 184, 0.18);
    --text-main: #F8FAFC;
    --text-muted: #94A3B8;
    --accent-blue: #2563EB;
    --accent-green: #10B981;
    --accent-red: #EF4444;
    --accent-amber: #F59E0B;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg-main);
    color: var(--text-main);
    font-family: Inter, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .num { font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace; font-variant-numeric: tabular-nums; }
  .muted { color: var(--text-muted); font-size: 13px; }
  .app-shell { display: flex; min-height: 100vh; width: 100%; background: radial-gradient(circle at top right, rgba(37, 99, 235, 0.08), transparent 45%), var(--bg-main); }
  .sidebar {
    width: 240px;
    flex: 0 0 240px;
    background: var(--bg-panel);
    border-right: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    padding: 16px 12px;
    position: sticky;
    top: 0;
    height: 100vh;
    z-index: 40;
  }
  .side-brand {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 8px 16px;
    cursor: pointer;
    border-bottom: 1px solid var(--border);
    margin-bottom: 12px;
  }
  .side-brand-title { font-weight: 800; font-size: 17px; letter-spacing: -0.02em; color: var(--text-main); }
  .side-menu-label { font-size: 11px; font-weight: 700; letter-spacing: 0.08em; color: var(--text-muted); text-transform: uppercase; padding: 8px 12px 6px; margin-top: 4px; }
  .side-nav { display: flex; flex-direction: column; gap: 6px; margin-top: 2px; }
  .side-item {
    width: 100%;
    text-align: left;
    background: transparent;
    border: 1px solid transparent;
    color: #CBD5E1;
    padding: 11px 14px;
    border-radius: 10px;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
  }
  .side-item:hover { background: var(--bg-elevated); color: var(--text-main); }
  .side-item.active {
    background: linear-gradient(90deg, rgba(37, 99, 235, 0.28), rgba(37, 99, 235, 0.12));
    border-color: rgba(59, 130, 246, 0.55);
    color: #FFFFFF;
  }
  .side-footer { border-top: 1px solid var(--border); padding-top: 12px; }
  .main-area { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .topbar {
    height: 60px;
    background: rgba(11, 17, 32, 0.92);
    backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 20px;
    position: sticky;
    top: 0;
    z-index: 30;
    gap: 12px;
  }
  .topbar-left, .topbar-right { display: flex; align-items: center; gap: 10px; }
  .logo-toggle-btn {
    display: none;
    align-items: center;
    gap: 8px;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    color: var(--text-main);
    padding: 6px 10px;
    border-radius: 10px;
    font-weight: 700;
    cursor: pointer;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 11px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 700;
    background: var(--bg-elevated);
    color: #F8FAFC;
    border: 1px solid rgba(148, 163, 184, 0.28);
  }
  .live-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--accent-green); display: inline-block; }
  .screen-wrap { padding: 20px; max-width: 1440px; width: 100%; margin: 0 auto; }
  .screen-view { display: none; gap: 18px; }
  .screen-view.two-col { grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); align-items: start; }
  .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; }
  .kpi-card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 16px;
  }
  .kpi-val { font-size: 22px; font-weight: 800; margin-top: 6px; color: var(--text-main); }
  .card, .galaxy-card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 18px;
  }
  .card-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 14px; }
  .card-title { margin: 0; font-size: 16px; font-weight: 800; letter-spacing: -0.01em; color: var(--text-main); }
  .info-box {
    background: rgba(11, 17, 32, 0.78);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 12px 14px;
    margin-bottom: 14px;
    color: #E2E8F0;
    font-size: 13px;
    line-height: 1.5;
  }
  .controls { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; align-items: center; }
  input, select {
    background: var(--bg-panel);
    color: var(--text-main);
    border: 1px solid rgba(148, 163, 184, 0.26);
    border-radius: 10px;
    padding: 9px 12px;
    font-size: 13px;
    min-width: 130px;
    flex: 1 1 150px;
  }
  input:focus, select:focus { outline: none; border-color: #3B82F6; }
  @keyframes bpPanelEnter {
    from { opacity: 0; transform: translateY(10px) scale(0.992); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }
  @keyframes bpPulseGlow {
    0%, 100% { box-shadow: 0 18px 40px rgba(2, 6, 23, 0.55); }
    50% { box-shadow: 0 22px 48px rgba(15, 23, 42, 0.72); }
  }
  .screen-view.active {
    animation: bpPanelEnter 0.28s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .card, .galaxy-card {
    transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1), border-color 0.22s ease, box-shadow 0.22s ease;
  }
  .card:hover, .galaxy-card:hover {
    border-color: rgba(125, 211, 252, 0.32);
    box-shadow: 0 14px 32px rgba(2, 6, 23, 0.45);
  }
  .act-btn {
    position: relative;
    overflow: hidden;
    background: linear-gradient(180deg, rgba(30, 41, 59, 0.95), rgba(15, 23, 42, 0.98));
    color: #F8FAFC;
    border: 1px solid rgba(148, 163, 184, 0.28);
    border-radius: 11px;
    padding: 10px 15px;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    transition: transform 0.16s cubic-bezier(0.22, 1, 0.36, 1), background 0.2s ease, border-color 0.2s ease, box-shadow 0.2s ease;
  }
  .act-btn:hover:not(:disabled) {
    background: linear-gradient(180deg, rgba(51, 65, 85, 0.98), rgba(30, 41, 59, 1));
    border-color: rgba(125, 211, 252, 0.45);
    transform: translateY(-1.5px);
    box-shadow: 0 8px 18px rgba(2, 6, 23, 0.45);
  }
  .act-btn:active:not(:disabled) {
    transform: translateY(1px) scale(0.965);
    box-shadow: 0 2px 6px rgba(2, 6, 23, 0.5);
  }
  .act-btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .act-btn.primary {
    background: linear-gradient(135deg, #10B981, #059669);
    border-color: rgba(52, 211, 153, 0.55);
    color: #03150E;
    box-shadow: 0 8px 20px rgba(16, 185, 129, 0.22);
  }
  .act-btn.primary:hover:not(:disabled) {
    background: linear-gradient(135deg, #34D399, #10B981);
    box-shadow: 0 12px 24px rgba(16, 185, 129, 0.34);
  }
  .act-btn.danger {
    background: linear-gradient(135deg, #EF4444, #DC2626);
    border-color: rgba(248, 113, 113, 0.5);
    color: #FFFFFF;
    box-shadow: 0 8px 20px rgba(239, 68, 68, 0.22);
  }
  .act-btn.danger:hover:not(:disabled) {
    background: linear-gradient(135deg, #F87171, #EF4444);
    box-shadow: 0 12px 24px rgba(239, 68, 68, 0.34);
  }
  .qr-stage-box {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    padding: 18px 16px;
    border: 1px solid rgba(125, 211, 252, 0.22);
    border-radius: 16px;
    background: radial-gradient(circle at top, rgba(56, 189, 248, 0.12), rgba(8, 13, 26, 0.95) 70%);
    margin-bottom: 14px;
  }
  .settings-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
    gap: 12px;
    margin-bottom: 16px;
  }
  .settings-tile {
    padding: 14px 16px;
    border-radius: 13px;
    background: rgba(11, 17, 32, 0.85);
    border: 1px solid rgba(148, 163, 184, 0.2);
    transition: border-color 0.2s ease, transform 0.2s ease;
  }
  .settings-tile:hover {
    border-color: rgba(56, 189, 248, 0.4);
    transform: translateY(-2px);
  }
  .admin-auth-shell {
    position: relative;
    max-width: 680px;
    margin: 12px auto;
    width: 100%;
    background: linear-gradient(160deg, rgba(15, 23, 42, 0.96), rgba(8, 13, 26, 0.98)) !important;
    border: 1px solid rgba(56, 189, 248, 0.32) !important;
    animation: bpPanelEnter 0.3s cubic-bezier(0.22, 1, 0.36, 1);
  }
  #adminProtectedArea.admin-unlocked {
    display: flex !important;
    flex-direction: column;
    gap: 18px;
    animation: bpPanelEnter 0.32s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .table-wrap { width: 100%; overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th {
    text-align: left;
    padding: 10px 10px;
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-muted);
    border-bottom: 1px solid var(--border);
  }
  td {
    padding: 10px 10px;
    border-bottom: 1px solid rgba(148, 163, 184, 0.1);
    color: #F1F5F9;
    vertical-align: middle;
  }
  .toast {
    display: none;
    position: fixed;
    right: 20px;
    bottom: 20px;
    background: #0F172A;
    color: #F8FAFC;
    border: 1px solid var(--accent-green);
    border-radius: 12px;
    padding: 12px 16px;
    font-size: 13px;
    font-weight: 700;
    z-index: 99;
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.55);
  }
  .sidebar-backdrop { display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.6); z-index: 35; }
  @media (max-width: 900px) {
    .logo-toggle-btn { display: inline-flex; }
    .sidebar { position: fixed; left: -256px; transition: left 0.2s ease; }
    .sidebar.open { left: 0; }
    .sidebar-backdrop.open { display: block; }
  }

  .auth-modal-card {
    max-width: 400px;
    width: 100%;
    background: linear-gradient(180deg, #0E1629 0%, #090E1B 100%);
    border: 1px solid rgba(59, 130, 246, 0.35);
    border-radius: 18px;
    padding: 22px;
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.8);
  }
  .auth-tabs {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 6px;
    background: #060A14;
    padding: 4px;
    border-radius: 11px;
    border: 1px solid rgba(148, 163, 184, 0.14);
    margin-bottom: 16px;
  }
  .auth-tabs .act-btn {
    padding: 7px 6px;
    font-size: 12px;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: #94A3B8;
  }
  .auth-tabs .act-btn.primary {
    background: #10B981;
    color: #03150E;
    font-weight: 800;
  }
  .auth-stack {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .auth-stack input {
    width: 100%;
    height: 42px;
    flex: none !important;
    padding: 0 13px;
    font-size: 13px;
    border-radius: 10px;
    background: #0B1222;
    border: 1px solid rgba(148, 163, 184, 0.22);
    color: #F8FAFC;
  }
  .auth-stack input:focus {
    border-color: #3B82F6;
    box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.18);
  }
  .auth-stack input:-webkit-autofill {
    -webkit-box-shadow: 0 0 0 100px #0B1222 inset !important;
    -webkit-text-fill-color: #F8FAFC !important;
  }
  .auth-otp-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .auth-otp-row .act-btn, .auth-otp-row input {
    height: 40px;
    margin: 0;
  }
  .auth-submit-btn {
    width: 100%;
    height: 42px;
    margin-top: 2px;
    font-size: 13px;
    font-weight: 800;
    border-radius: 10px;
  }


/* === BharatPips Soft Matte Theme & Motion Polish === */
:root {
  --bp-bg-deep: #090d14;
  --bp-card-bg: rgba(17, 24, 39, 0.88);
  --bp-card-border: rgba(148, 163, 184, 0.14);
  --bp-accent-emerald: #10b981;
  --bp-accent-soft-cyan: #67e8f9;
  --bp-ease-spring: cubic-bezier(0.22, 1, 0.36, 1);
}

html {
  scroll-behavior: smooth;
}

body {
  background:
    radial-gradient(circle at 15% 12%, rgba(16, 185, 129, 0.04), transparent 45%),
    radial-gradient(circle at 85% 18%, rgba(100, 116, 139, 0.05), transparent 45%),
    var(--bp-bg-deep) !important;
}

.card, .panel, .box, [class*="card"] {
  border-color: var(--bp-card-border);
  box-shadow: 0 6px 18px -10px rgba(0, 0, 0, 0.45);
  transition: transform 0.22s var(--bp-ease-spring), border-color 0.22s ease, box-shadow 0.22s var(--bp-ease-spring);
}

.card:hover, .panel:hover {
  border-color: rgba(148, 163, 184, 0.26);
  box-shadow: 0 10px 24px -12px rgba(0, 0, 0, 0.55);
}

button, .act-btn, .side-item, .badge {
  box-shadow: none !important;
  text-shadow: none !important;
  filter: none !important;
  transition:
    transform 0.16s var(--bp-ease-spring),
    background-color 0.2s ease,
    border-color 0.2s ease,
    opacity 0.2s ease !important;
  will-change: transform;
}

button:hover, .act-btn:hover, .side-item:hover {
  transform: translateY(-1px);
}

button:active, .act-btn:active, .side-item:active, .badge:active {
  transform: scale(0.97) translateY(0) !important;
}

.act-btn.primary, button.primary {
  background: #0f766e !important;
  border-color: rgba(45, 212, 191, 0.28) !important;
  color: #f0fdfa !important;
}

.act-btn.primary:hover, button.primary:hover {
  background: #0d9488 !important;
}

.side-item.active, #nav-admin.active, #nav-admin {
  background: rgba(30, 41, 59, 0.72) !important;
  border: 1px solid rgba(148, 163, 184, 0.22) !important;
  border-left: 3px solid #34d399 !important;
  box-shadow: none !important;
}

@keyframes bpFadeUp {
  from {
    opacity: 0;
    transform: translateY(8px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.bp-reveal {\n  animation: none !important;\n  opacity: 1 !important;\n  transform: none !important;\n}

@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}

/* === BharatPips Strict Anti-Neon Soft Matte Override === */
@keyframes bpPulseGlow {
  0%, 100% { box-shadow: none !important; }
  50% { box-shadow: none !important; }
}

.side-nav .side-item,
.side-nav .side-item.active,
#nav-admin,
#nav-admin.active {
  box-shadow: none !important;
  text-shadow: none !important;
  filter: none !important;
  outline: none !important;
}

#nav-admin,
#nav-admin.active {
  background: rgba(30, 41, 59, 0.72) !important;
  border: 1px solid rgba(148, 163, 184, 0.22) !important;
  border-left: 3px solid #34d399 !important;
  color: #f1f5f9 !important;
}
</style>
</head>
<body>
  <!-- First-Time Login / Sign-In Gate (Shown only when not yet signed in; once signed in, persists without asking again) -->
  <div id="entryAuthModal" style="display:none;position:fixed;inset:0;background:rgba(4,7,15,0.92);backdrop-filter:blur(12px);z-index:200;align-items:center;justify-content:center;padding:16px;">
    <div class="auth-modal-card">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;">
        <div style="display:flex;align-items:center;gap:10px;"><img src="/logo.png" alt="BharatPips" style="width:76px;height:76px;object-fit:contain;border-radius:12px;flex:0 0 auto;" /></div>
        <span class="badge" style="font-size:11px;">1 BP = $1</span>
      </div>

      <div class="auth-tabs">
        <button type="button" id="authTabSignin" class="act-btn primary" data-act="switch_auth_box" data-box="signin">Sign In</button>
        <button type="button" id="authTabSignup" class="act-btn" data-act="switch_auth_box" data-box="signup">Sign Up</button>
        <button type="button" id="authTabForgot" class="act-btn" data-act="switch_auth_box" data-box="forgot">Forgot Pass</button>
      </div>

      <!-- Sign In -->
      <div id="authBoxSignin" class="auth-stack">
        <input id="signinIdInput" type="text" placeholder="Email ID or BP ID (e.g. BP001)" autocomplete="username" />
        <input id="signinPassInput" type="password" placeholder="Password" autocomplete="current-password" />
        <button type="button" class="act-btn primary auth-submit-btn" data-act="do_signin">Sign In</button>
      </div>

      <!-- Sign Up (Email OTP Required) -->
      <div id="authBoxSignup" class="auth-stack" style="display:none;">
        <input id="signupNameInput" type="text" placeholder="Full Name" />
        <input id="signupEmailInput" type="email" placeholder="Email Address" />
        <input id="signupPassInput" type="password" placeholder="Create Password" />
        <div class="auth-otp-row">
          <button type="button" class="act-btn" data-act="send_signup_otp">Send Email OTP</button>
          <input id="signupOtpInput" type="text" placeholder="6-Digit OTP" />
        </div>
        <button type="button" class="act-btn primary auth-submit-btn" data-act="do_signup">Verify &amp; Create Account</button>
      </div>

      <!-- Forgot Password -->
      <div id="authBoxForgot" class="auth-stack" style="display:none;">
        <input id="forgotIdInput" type="text" placeholder="Registered Email ID or BP ID" />
        <div class="auth-otp-row">
          <button type="button" class="act-btn" data-act="send_reset_otp">Send Reset OTP</button>
          <input id="forgotOtpInput" type="text" placeholder="6-Digit OTP" />
        </div>
        <input id="forgotNewPassInput" type="password" placeholder="New Password" />
        <button type="button" class="act-btn primary auth-submit-btn" data-act="do_reset_pass">Reset Password</button>
      </div>
    </div>
  </div>

  <div id="sidebarBackdrop" class="sidebar-backdrop"></div>
  <div class="app-shell">
    <aside id="sidebar" class="sidebar">
      <div>
        <div class="side-brand" data-nav="overview" style="justify-content:center;padding:12px 10px 18px;margin-bottom:16px;">
          <img id="mainBrandLogo" src="/logo.png" alt="BharatPips" style="width:100%;max-width:196px;max-height:92px;object-fit:contain;display:block;border-radius:10px;" />
        </div>
        <div class="side-menu-label">Menu</div>
        <nav class="side-nav">
          <button type="button" id="nav-trade" class="side-item active" data-nav="trade">Chart &amp; Trade</button>
          <button type="button" id="nav-dashboard" class="side-item" data-nav="dashboard">Dashboard</button>
          <button type="button" id="nav-overview" class="side-item" data-nav="overview">Overview</button>
          <button type="button" id="nav-competitions" class="side-item" data-nav="competitions">Competitions</button>
          <button type="button" id="nav-wallet" class="side-item" data-nav="wallet">Wallet &amp; Credits</button>
          <button type="button" id="nav-auth" class="side-item" data-nav="auth">KYC</button>
          <button type="button" id="nav-ranking" class="side-item" data-nav="ranking">Ranking</button>
          <button type="button" id="nav-tickets" class="side-item" data-nav="tickets">Tickets &amp; Alerts</button>
          <button type="button" id="nav-rules" class="side-item" data-nav="rules">Rules &amp; Policies</button>
          <button type="button" id="nav-settings" class="side-item" data-nav="settings">Settings</button>
          <!-- Admin option hidden for normal users; only visible when logged in as bharatpipsofficial@gmail.com -->
          <button type="button" id="nav-admin" class="side-item" data-nav="admin" style="display:none;">Galaxy Admin</button>
        </nav>
      </div>
      <div class="side-footer">
        <div id="sideUserBpBadge" class="badge" style="margin-bottom:6px;">ID: BP001</div>
        <div class="muted" style="font-size:12px;">1 BP Coin = $1 Value</div>
      </div>
    </aside>

    <div class="main-area">
      <header class="topbar">
        <div class="topbar-left">
          <button type="button" id="sidebarToggleBtn" class="logo-toggle-btn" aria-label="Open menu">
            <img src="/logo.png" alt="BharatPips" style="width:34px;height:34px;object-fit:contain;border-radius:7px;" />
            <span>Menu</span>
          </button>
          <span id="screenTitleBadge" class="badge"><span class="live-dot"></span>CHART &amp; TRADE</span>
        </div>
        <div class="topbar-right">
          <span id="bp-top-coin-pill" style="display:inline-flex;align-items:center;gap:5px;padding:5px 10px;border-radius:999px;background:#111827;border:1px solid rgba(52,211,153,0.35);color:#E2E8F0;font-size:12px;font-weight:600;line-height:1;white-space:nowrap;flex-shrink:0;"><span>BP</span><strong id="bp-coin-amount" style="color:#34D399;font-weight:700;">0</strong></span>
          <span id="topFeedBadge" class="badge">LIVE FEED</span>
          <button type="button" id="notifBadge" class="badge" style="cursor:pointer;color:#F8FAFC;background:#1E293B;" data-nav="tickets">1 Unread</button>
          <button type="button" class="act-btn primary" data-nav="trade">Trade Live</button>
        </div>
      </header>

      <main class="screen-wrap">
        <div id="toast" class="toast"></div>

        <!-- OVERVIEW -->
        <section id="view-overview" class="screen-view">
          <div class="kpi-grid">
            <div class="kpi-card">
              <div class="muted">BP Coin Balance (1 BP = $1)</div>
              <div id="ovWallet" class="kpi-val num">0 BP ($0)</div>
            </div>
            <div class="kpi-card">
              <div class="muted">Competition Account Equity</div>
              <div id="ovEquity" class="kpi-val num">$0.00</div>
            </div>
            <div class="kpi-card">
              <div class="muted">BTC / USD Live</div>
              <div id="ovBtc" class="kpi-val num" style="color:#10B981;">$95,000.00</div>
            </div>
            <div class="kpi-card">
              <div class="muted">Competition Account</div>
              <div id="ovStatus" class="kpi-val" style="font-size:15px;">None Active (0 BP)</div>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Live Market Watchlist</h2>
              <span class="badge"><span class="live-dot"></span>REAL-TIME PRICES</span>
            </div>
            <div id="ovMarketStrip" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-bottom:14px;"></div>
            <div class="controls" style="margin-bottom:0;">
              <button type="button" class="act-btn primary" data-nav="wallet">Buy BP Coins (Topup)</button>
              <button type="button" class="act-btn" data-nav="competitions">Buy / Join Competition</button>
              <button type="button" class="act-btn" data-nav="trade">Chart &amp; Trade</button>
              <button type="button" class="act-btn" data-nav="auth">Email KYC</button>
            </div>
          </div>

          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:18px;">
                      <div class="card">
            <div class="card-head">
              <h2 class="card-title">Account Outcome Tracker (Breached • Active • Passed / Win)</h2>
              <span class="badge">LIVE STATUS</span>
            </div>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px;">
              <div class="settings-tile" style="border-color:rgba(239,68,68,0.35);">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                  <strong style="color:#F87171;font-size:12px;text-transform:uppercase;letter-spacing:0.05em;">Breached</strong>
                  <span id="ovBreachedCount" class="badge num">0</span>
                </div>
                <div id="ovBreachedList" class="muted" style="font-size:12.5px;line-height:1.55;">No breached accounts yet.</div>
              </div>
              <div class="settings-tile" style="border-color:rgba(56,189,248,0.35);">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                  <strong style="color:#38BDF8;font-size:12px;text-transform:uppercase;letter-spacing:0.05em;">Active</strong>
                  <span id="ovActiveCount" class="badge num">0</span>
                </div>
                <div id="ovActiveList" class="muted" style="font-size:12.5px;line-height:1.55;">No active accounts yet.</div>
              </div>
              <div class="settings-tile" style="border-color:rgba(16,185,129,0.35);">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                  <strong style="color:#34D399;font-size:12px;text-transform:uppercase;letter-spacing:0.05em;">Passed / Win</strong>
                  <span id="ovPassedCount" class="badge num">0</span>
                </div>
                <div id="ovPassedList" class="muted" style="font-size:12.5px;line-height:1.55;">No passed/winning accounts yet.</div>
              </div>
            </div>
          </div>

<div class="card">
              <div class="card-head">
                <h2 class="card-title">How BP Coins &amp; Competitions Work</h2>
                <span class="badge">1 BP = $1</span>
              </div>
              <div class="info-box" style="margin-bottom:0;">
                <div style="margin-bottom:8px;"><strong>1. Zero Start:</strong> Accounts start at <strong>0 BP Coins</strong> and no active competition account.</div>
                <div style="margin-bottom:8px;"><strong>2. Rule Breach Lock:</strong> Touching any enabled drawdown/rule immediately breaches the account without pushing equity below zero.</div>
                <div><strong>3. Live Trade P&amp;L:</strong> Open trades update P&amp;L tick-by-tick with market movement.</div>
              </div>
            </div>

            <div class="card">
              <div class="card-head">
                <h2 class="card-title">Competition Rank Board</h2>
                <span id="ovLbBadge" class="badge">PER COMPETITION</span>
              </div>
              <div class="table-wrap">
                <table style="table-layout:fixed;width:100%;">
                  <thead>
                    <tr>
                      <th style="width:14%;">Rank</th>
                      <th style="width:34%;">Player</th>
                      <th style="width:18%;">Return %</th>
                      <th style="width:18%;">Max DD</th>
                      <th style="width:16%;">State</th>
                    </tr>
                  </thead>
                  <tbody id="lbRowsOverview"></tbody>
                </table>
              </div>
            </div>
          </div>
        </section>

        <!-- DASHBOARD -->
        <section id="view-dashboard" class="screen-view">
          <div class="kpi-grid">
            <div class="kpi-card">
              <div class="muted">BP Coin Wallet</div>
              <div id="kpiWallet" class="kpi-val num">0 BP</div>
            </div>
            <div class="kpi-card">
              <div class="muted">Competition Equity</div>
              <div id="kpiEquity" class="kpi-val num">$0.00</div>
            </div>
            <div class="kpi-card">
              <div class="muted">BTC / USD Live</div>
              <div id="kpiBtc" class="kpi-val num" style="color:#10B981;">$95,000.00</div>
            </div>
            <div class="kpi-card">
              <div class="muted">Open Trades &amp; Live P&amp;L</div>
              <div id="kpiPos" class="kpi-val num">0 ($0.00)</div>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Live Market Pulse</h2>
              <span class="badge" id="dashFeedStatus">SYNCED</span>
            </div>
            <div id="dashMarketStrip" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;"></div>
          </div>

          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Dashboard Account Snapshot</h2>
              <span class="badge">LIVE TERMINAL</span>
            </div>
            <div id="dashAccountBox" class="info-box"></div>
            <div class="controls" style="margin-bottom:0;">
              <button type="button" class="act-btn primary" data-nav="competitions">Competitions</button>
              <button type="button" class="act-btn" data-nav="wallet">BP Coin Wallet</button>
              <button type="button" class="act-btn" data-nav="trade">Open Chart &amp; Trade</button>
            </div>
          </div>
        </section>

        <!-- CHART & TRADE -->
        <section id="view-trade" class="screen-view">
          <div class="card">
            <div class="card-head" style="flex-wrap:wrap;">
              <div>
                <h2 class="card-title">Live Movable Multi-Pair Chart &amp; Execution</h2>
                <div class="muted" style="font-size:12px;">Drag to pan • Scroll or +/- to zoom • Live P&amp;L updates on every market tick</div>
              </div>
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                <span id="btcBadge" class="badge num">BTC/USD $95,000.00</span>
                <span id="feedSourceBadge" class="badge">FEED: CONNECTING...</span>
              </div>
            </div>

            <div class="controls">
              <select id="pairSelect">
                <option value="BTCUSDT">BTC / USD (Bitcoin)</option>
                <option value="ETHUSDT">ETH / USD (Ethereum)</option>
                <option value="SOLUSDT">SOL / USD (Solana)</option>
                <option value="BNBUSDT">BNB / USD (BNB)</option>
                <option value="XRPUSDT">XRP / USD (Ripple)</option>
              </select>
              <select id="tfSelect">
                <option value="1m">1m Candle</option>
                <option value="5m">5m Candle</option>
                <option value="15m">15m Candle</option>
                <option value="1h">1h Candle</option>
                <option value="4h">4h Candle</option>
              </select>
              <button type="button" class="act-btn" data-act="chart_zoom_in">Zoom +</button>
              <button type="button" class="act-btn" data-act="chart_zoom_out">Zoom -</button>
              <button type="button" class="act-btn" data-act="chart_pan_left">&larr; Older</button>
              <button type="button" class="act-btn" data-act="chart_pan_right">Newer &rarr;</button>
              <button type="button" class="act-btn primary" data-act="chart_reset_live">Live View</button>
            </div>

            <div style="position:relative;width:100%;margin-bottom:14px;">
              <canvas id="btcChart" style="width:100%;height:320px;display:block;background:#050914;border:1px solid var(--border);border-radius:14px;cursor:grab;touch-action:none;"></canvas>
            </div>

            <div class="controls">
              <select id="levSelect">
                <option value="1">Leverage 1:1</option>
                <option value="2">Leverage 1:2</option>
                <option value="5">Leverage 1:5</option>
                <option value="10" selected>Leverage 1:10</option>
              </select>
              <input id="qtyInput" type="number" value="1" min="0.01" step="0.01" placeholder="Size / Qty" />
              <input id="slInput" type="number" step="0.01" placeholder="Stop Loss (optional)" />
              <input id="tpInput" type="number" step="0.01" placeholder="Take Profit (optional)" />
              <button type="button" class="act-btn primary" data-act="open_trade" data-side="buy">BUY / LONG</button>
              <button type="button" class="act-btn danger" data-act="open_trade" data-side="sell">SELL / SHORT</button>
            </div>

            <div class="card-head" style="margin-top:14px;margin-bottom:8px;">
              <h3 class="card-title" style="font-size:14px;">Active &amp; Recent Trade History</h3>
              <button type="button" class="act-btn" style="padding:5px 10px;font-size:12px;" data-act="clear_trade_history">Clear History</button>
            </div>
            <div class="table-wrap" style="max-height:260px;overflow-y:auto;">
              <table>
                <thead>
                  <tr>
                    <th>ID / Pair</th>
                    <th>Side</th>
                    <th>Qty</th>
                    <th>Entry</th>
                    <th>Live</th>
                    <th>Live P&amp;L</th>
                    <th>State</th>
                  </tr>
                </thead>
                <tbody id="posRows"></tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- COMPETITIONS -->
        <section id="view-competitions" class="screen-view">
          <div id="joinedCompetitionsSection" class="card" style="display:none;">
            <div class="card-head">
              <h2 class="card-title">Joined Competition Account</h2>
              <span id="joinedAccountStateBadge" class="badge">ACTIVE ACCOUNT</span>
            </div>
            <div id="joinedCompetitionDetails" class="info-box"></div>
            <div id="joinedCompetitionRulesGrid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin-bottom:14px;"></div>
            <div class="controls" style="margin-bottom:0;">
              <button type="button" class="act-btn primary" data-nav="trade">Trade This Competition</button>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Competitions (Buy With BP Coins • 1 BP = $1)</h2>
              <span id="compStatusBadge" class="badge">COMING SOON</span>
            </div>
            <div id="publishedCompetitionsContainer"></div>
          </div>
        </section>

        <!-- WALLET & PAYOUTS -->
        <section id="view-wallet" class="screen-view">
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:18px;">
            <div class="card">
              <div class="card-head">
                <h2 class="card-title">BP Credits Topup (Payment Gateway)</h2>
                <span id="balBadge" class="badge num">0 BP ($0)</span>
              </div>
              <div class="qr-stage-box">
                <div style="font-size:12px;font-weight:800;letter-spacing:0.04em;text-transform:uppercase;color:#7DD3FC;">Scan QR to Pay &bull; 1 BP Coin = $1</div>
                <img id="pytmQrImg" src="/pytm.jpg" alt="BharatPips Payment QR" style="width:176px;height:176px;object-fit:contain;border-radius:14px;background:#FFFFFF;padding:8px;box-shadow:0 10px 24px rgba(0,0,0,0.45);" onerror="this.style.display='none';document.getElementById('pytmQrFallback').style.display='block';" />
                <div id="pytmQrFallback" class="muted" style="display:none;text-align:center;">Place <strong>pytm.jpg</strong> inside <code>public/pytm.jpg</code>.</div>
                <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:2px;">
                  <button type="button" class="act-btn" style="padding:5px 11px;font-size:12px;" onclick="var i=document.getElementById('topAmt');if(i){i.value='25';}">+25 BP</button>
                  <button type="button" class="act-btn" style="padding:5px 11px;font-size:12px;" onclick="var i=document.getElementById('topAmt');if(i){i.value='100';}">+100 BP</button>
                  <button type="button" class="act-btn" style="padding:5px 11px;font-size:12px;" onclick="var i=document.getElementById('topAmt');if(i){i.value='250';}">+250 BP</button>
                  <button type="button" class="act-btn" style="padding:5px 11px;font-size:12px;" onclick="var i=document.getElementById('topAmt');if(i){i.value='500';}">+500 BP</button>
                </div>
              </div>
              <div class="controls">
                <input id="topAmt" type="number" value="" min="1" placeholder="BP Coins Amount (1 BP = $1)" />
                <button type="button" id="gwPayBtn" class="act-btn primary">Pay via Gateway (Razorpay Ready)</button>
                <span id="gwStatusBadge" class="badge">GATEWAY READY</span>
                <div class="muted" style="font-size:12px;width:100%;margin-top:4px;">Simulation Credits (non-cash practice unit). Avoid direct public QR/UTR loads on active bank accounts; use structured gateway/sandbox flow.</div>
              </div>
            </div>

            <div class="card">
              <div class="card-head">
                <h2 class="card-title">BP Coin Withdrawal / Payout</h2>
                <span class="badge">ADMIN APPROVED</span>
              </div>
              <div class="controls">
                <input id="payAmt" type="number" min="1" placeholder="BP Coins to Withdraw" />
                <input id="payDest" type="text" placeholder="Payout UPI / Wallet Destination" />
                <button type="button" class="act-btn primary" data-act="submit_payout">Request BP Payout</button>
              </div>
              <div class="table-wrap">
                <table>
                  <thead><tr><th>ID</th><th>BP Amount</th><th>Destination</th><th>Status</th></tr></thead>
                  <tbody id="payoutRows"></tbody>
                </table>
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <h2 class="card-title">BP Coin Ledger</h2>
              <span class="badge">1 BP = $1</span>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Type</th><th>Direction</th><th>BP Amount</th><th>BP Balance</th><th>Note</th></tr></thead>
                <tbody id="ledgerRows"></tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- KYC -->
        <section id="view-auth" class="screen-view two-col">
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Step 1: Email, Password &amp; OTP Verification</h2>
              <span id="authBadge" class="badge">UNVERIFIED</span>
            </div>
            <p class="muted" style="margin-top:0;">Once verified, your <strong>Email ID is permanently locked</strong> to your account and sequential <strong>BP</strong> ID.</p>
            <div class="controls">
              <input id="authName" type="text" placeholder="Full Name" />
              <input id="authTarget" type="email" placeholder="Email Address" />
            </div>
            <div class="controls">
              <input id="authPass" type="password" placeholder="Account Password" autocomplete="new-password" />
              <button type="button" class="act-btn" data-act="request_otp">Send Email OTP</button>
            </div>
            <div class="controls">
              <input id="authOtp" type="text" placeholder="Enter 6-digit OTP from email" />
              <button type="button" class="act-btn primary" data-act="verify_otp">Verify &amp; Lock Email</button>
            </div>
            <div id="authStatus" class="muted">Enter email &amp; password, then click Send Email OTP.</div>

            <hr style="border:none;border-top:1px solid var(--border);margin:18px 0;" />

            <div class="card-head">
              <h2 class="card-title">Step 2: KYC Verification Details</h2>
              <span id="kycStatusBadge" class="badge">NOT SUBMITTED</span>
            </div>
            <div class="controls">
              <input id="kycFullName" type="text" placeholder="Legal Full Name (as per ID)" />
              <input id="kycDob" type="date" title="Date of Birth" />
            </div>
            <div class="controls">
              <input id="kycCountry" type="text" value="India" placeholder="Country" />
              <input id="kycState" type="text" placeholder="State" />
              <input id="kycCity" type="text" placeholder="City" />
            </div>
            <div class="controls">
              <input id="kycAddress" type="text" placeholder="Full Street Address" />
              <input id="kycPincode" type="text" placeholder="PIN / Postal Code" />
            </div>
            <div class="controls">
              <input id="kycPhone" type="tel" placeholder="Phone Number" />
              <input id="kycInstaInput" type="text" placeholder="Instagram ID (Optional)" />
            </div>
            <div class="controls">
              <input id="kycPan" type="text" placeholder="PAN Number" />
              <select id="kycIdType">
                <option value="Aadhaar">Aadhaar Card</option>
                <option value="Passport">Passport</option>
                <option value="Driving License">Driving License</option>
                <option value="Voter ID">Voter ID</option>
              </select>
              <input id="kycIdNumber" type="text" placeholder="ID Document Number" />
            </div>
            <div class="controls" style="margin-bottom:0;">
              <button type="button" class="act-btn primary" data-act="submit_kyc">Submit KYC Details</button>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Account Lock &amp; KYC Summary</h2>
              <span id="emailLockBadge" class="badge">EMAIL UNLOCKED</span>
            </div>
            <div id="authProfileBox" class="info-box" style="margin-bottom:0;">
              <div class="settings-grid" style="margin-bottom:10px;">
                <div class="settings-tile">
                  <div class="muted" style="font-size:11px;text-transform:uppercase;letter-spacing:0.05em;">BP ID</div>
                  <div id="kycSummaryBp" class="num" style="font-size:15px;font-weight:800;margin-top:4px;color:#38BDF8;">BP001</div>
                </div>
                <div class="settings-tile">
                  <div class="muted" style="font-size:11px;text-transform:uppercase;letter-spacing:0.05em;">Account Email</div>
                  <div id="kycSummaryEmail" style="font-size:13px;font-weight:700;margin-top:4px;color:#F8FAFC;word-break:break-all;">bharatpipsofficial@gmail.com</div>
                </div>
                <div class="settings-tile">
                  <div class="muted" style="font-size:11px;text-transform:uppercase;letter-spacing:0.05em;">KYC Status</div>
                  <div id="kycSummaryStatus" class="num" style="font-size:14px;font-weight:800;margin-top:4px;color:#FBBF24;">NOT SUBMITTED</div>
                </div>
              </div>
              <div style="font-size:12px;color:#CBD5E1;margin-bottom:6px;">
                <strong style="color:#F8FAFC;">Email Lock:</strong> <span id="kycSummaryLock">Editable until OTP verification</span>
              </div>
              <div style="font-size:12px;color:#CBD5E1;">
                <strong style="color:#F8FAFC;">Submitted KYC:</strong> <span id="kycSummaryDetails" class="muted">No KYC record submitted yet.</span>
              </div>
            </div>
          </div>
        </section>

        <!-- RANKING -->
        <section id="view-ranking" class="screen-view">
          <div class="card">
            <div class="card-head" style="flex-wrap:wrap;">
              <h2 class="card-title">Competition Leaderboard</h2>
              <select id="rankingCompSelect" style="max-width:260px;"></select>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Rank</th><th>Player</th><th>Return %</th><th>Max DD %</th><th>Equity</th><th>State</th></tr></thead>
                <tbody id="lbRows"></tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- TICKETS & ALERTS -->
        <section id="view-tickets" class="screen-view two-col">
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Support Tickets</h2>
              <span class="badge">DESK</span>
            </div>
            <div class="controls">
              <input id="tktSubj" type="text" placeholder="Ticket Subject" />
              <input id="tktMsg" type="text" placeholder="Describe your issue" />
              <button type="button" class="act-btn primary" data-act="create_ticket">Raise Ticket</button>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>ID</th><th>Subject</th><th>Status</th><th>Admin Note</th></tr></thead>
                <tbody id="ticketRows"></tbody>
              </table>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Notifications &amp; Alerts</h2>
              <span class="badge">ALERTS</span>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Title</th><th>Message</th><th>State</th></tr></thead>
                <tbody id="notifRows"></tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- SETTINGS -->
        <section id="view-settings" class="screen-view">
          <div class="card" style="max-width:680px;">
            <div class="card-head">
              <h2 class="card-title">Platform Settings &amp; Session</h2>
              <span class="badge">CONFIG</span>
            </div>
            <div class="info-box">
              <div class="settings-grid">
                <div class="settings-tile">
                  <div class="muted" style="font-size:11px;text-transform:uppercase;letter-spacing:0.05em;">Active User ID</div>
                  <div id="settingsBpId" class="num" style="font-size:16px;font-weight:800;margin-top:4px;color:#38BDF8;">BP001</div>
                </div>
                <div class="settings-tile">
                  <div class="muted" style="font-size:11px;text-transform:uppercase;letter-spacing:0.05em;">Account Email</div>
                  <div id="settingsEmail" style="font-size:14px;font-weight:700;margin-top:4px;color:#F8FAFC;word-break:break-all;">bharatpipsofficial@gmail.com</div>
                </div>
                <div class="settings-tile">
                  <div class="muted" style="font-size:11px;text-transform:uppercase;letter-spacing:0.05em;">Currency Unit</div>
                  <div style="font-size:15px;font-weight:800;margin-top:4px;color:#34D399;">1 BP Coin = $1</div>
                </div>
              </div>
            </div>
            <div class="controls" style="margin-bottom:0;">
              <button type="button" class="act-btn danger" data-act="user_sign_out">Sign Out / Switch Account</button>
            </div>
          </div>
        </section>

        <!-- GALAXY ADMIN (Only for bharatpipsofficial@gmail.com + password 25097655) -->
        





<!-- RULES & POLICIES -->
        <section id="view-rules" class="screen-view">
          <div style="max-width:1180px;width:100%;display:grid;gap:18px;">
            <div class="card" style="border-radius:16px;padding:18px;">
              <h2 class="card-title" style="margin:0;font-size:20px;">Rules &amp; Terms</h2>
              <p class="muted" style="margin:6px 0 0 0;font-size:13px;">
                Separate sections for Trading Rules, Terms &amp; Conditions, and Payout Policies.
              </p>
              <p class="muted" style="margin:3px 0 0 0;font-size:12.5px;color:#CBD5E1;">
                Trading Rules, Terms &amp; Conditions aur Payout Policies ke alag-alag sections neeche diye gaye hain.
              </p>
            </div>

            <!-- 1. TRADING & ACCOUNT RULES -->
            <div class="card" style="border-radius:16px;padding:18px;border-left:4px solid #FBBF24;">
              <div class="card-head" style="margin-bottom:14px;">
                <div>
                  <h3 class="card-title" style="margin:0;font-size:17px;">Trading &amp; Account Rules</h3>
                  <div class="muted" style="font-size:12px;margin-top:2px;">Daily risk, drawdown, targets, active days &amp; account discipline</div>
                </div>
                <span class="badge">RULES</span>
              </div>
              <div id="bp-cat-trading" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:12px;">
                <div style="background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.16);border-radius:12px;padding:14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;">
                  <div>
                    <div style="font-size:12px;font-weight:800;color:#FBBF24;margin-bottom:5px;">01 &bull; Single Account &amp; KYC Lock</div>
                    <div style="font-size:13px;font-weight:600;color:#F8FAFC;line-height:1.5;">Each user must operate under their own verified identity; after KYC approval, key profile or payout details require admin approval to change.</div>
                  </div>
                  <div style="background:rgba(52,211,153,0.08);border:1px solid rgba(52,211,153,0.2);border-radius:8px;padding:9px 11px;font-size:12px;color:#D1FAE5;line-height:1.45;">
                    Har user ko apni asli identity se account chalana hoga; KYC approve hone ke baad zaroori profile ya payout details badalne ke liye admin approval lagegi.
                  </div>
                </div>

                <div style="background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.16);border-radius:12px;padding:14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;">
                  <div>
                    <div style="font-size:12px;font-weight:800;color:#FBBF24;margin-bottom:5px;">02 &bull; Daily &amp; Maximum Drawdown</div>
                    <div style="font-size:13px;font-weight:600;color:#F8FAFC;line-height:1.5;">Crossing the set daily loss limit or maximum overall drawdown breaches the account as per active plan rules.</div>
                  </div>
                  <div style="background:rgba(52,211,153,0.08);border:1px solid rgba(52,211,153,0.2);border-radius:8px;padding:9px 11px;font-size:12px;color:#D1FAE5;line-height:1.45;">
                    Jo daily loss ya maximum overall drawdown limit set hogi, usse cross karne par active rules ke hisaab se account breach ho jayega.
                  </div>
                </div>

                <div style="background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.16);border-radius:12px;padding:14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;">
                  <div>
                    <div style="font-size:12px;font-weight:800;color:#FBBF24;margin-bottom:5px;">03 &bull; Profit Target &amp; Minimum Trading Days</div>
                    <div style="font-size:13px;font-weight:600;color:#F8FAFC;line-height:1.5;">Both the required profit target and minimum trading days configured for the challenge or competition must be completed.</div>
                  </div>
                  <div style="background:rgba(52,211,153,0.08);border:1px solid rgba(52,211,153,0.2);border-radius:8px;padding:9px 11px;font-size:12px;color:#D1FAE5;line-height:1.45;">
                    Challenge ya competition ke liye jo profit target aur minimum trading days tay hain, dono poore karna zaroori hoga.
                  </div>
                </div>

                <div style="background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.16);border-radius:12px;padding:14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;">
                  <div>
                    <div style="font-size:12px;font-weight:800;color:#FBBF24;margin-bottom:5px;">04 &bull; Fair Trading &amp; Position Sizing</div>
                    <div style="font-size:13px;font-weight:600;color:#F8FAFC;line-height:1.5;">Trade within approved instruments and manage position size and leverage carefully so risk stays within account limits.</div>
                  </div>
                  <div style="background:rgba(52,211,153,0.08);border:1px solid rgba(52,211,153,0.2);border-radius:8px;padding:9px 11px;font-size:12px;color:#D1FAE5;line-height:1.45;">
                    Tay instruments mein trade karein aur lot size/leverage sambhal kar rakhein taaki risk limit ke andar rahe.
                  </div>
                </div>
              </div>
            </div>

            <!-- 2. TERMS & CONDITIONS -->
            <div class="card" style="border-radius:16px;padding:18px;border-left:4px solid #38BDF8;">
              <div class="card-head" style="margin-bottom:14px;">
                <div>
                  <h3 class="card-title" style="margin:0;font-size:17px;">Terms &amp; Conditions</h3>
                  <div class="muted" style="font-size:12px;margin-top:2px;">Platform usage, independent decisions, maintenance &amp; account security</div>
                </div>
                <span class="badge">T&amp;C</span>
              </div>
              <div id="bp-cat-tc" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:12px;">
                <div style="background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.16);border-radius:12px;padding:14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;">
                  <div>
                    <div style="font-size:12px;font-weight:800;color:#38BDF8;margin-bottom:5px;">01 &bull; Platform Scope</div>
                    <div style="font-size:13px;font-weight:600;color:#F8FAFC;line-height:1.5;">BharatPips provides trading challenges, competitions, and practice accounts governed by the rules stated here.</div>
                  </div>
                  <div style="background:rgba(52,211,153,0.08);border:1px solid rgba(52,211,153,0.2);border-radius:8px;padding:9px 11px;font-size:12px;color:#D1FAE5;line-height:1.45;">
                    BharatPips par challenges, competitions aur practice accounts yahan diye gaye rules ke mutabik chalte hain.
                  </div>
                </div>

                <div style="background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.16);border-radius:12px;padding:14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;">
                  <div>
                    <div style="font-size:12px;font-weight:800;color:#38BDF8;margin-bottom:5px;">02 &bull; Independent Decisions</div>
                    <div style="font-size:13px;font-weight:600;color:#F8FAFC;line-height:1.5;">Each trade, entry, and challenge attempt is made independently by the user; past results do not assure future outcomes.</div>
                  </div>
                  <div style="background:rgba(52,211,153,0.08);border:1px solid rgba(52,211,153,0.2);border-radius:8px;padding:9px 11px;font-size:12px;color:#D1FAE5;line-height:1.45;">
                    Har trade, entry aur challenge ka faisla user khud leta hai; pichle results se aage ke results pakke nahi hote.
                  </div>
                </div>

                <div style="background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.16);border-radius:12px;padding:14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;">
                  <div>
                    <div style="font-size:12px;font-weight:800;color:#38BDF8;margin-bottom:5px;">03 &bull; Rule Consent &amp; Maintenance</div>
                    <div style="font-size:13px;font-weight:600;color:#F8FAFC;line-height:1.5;">Entering an event or plan indicates acceptance of these terms; occasional market feed delays or maintenance windows may happen.</div>
                  </div>
                  <div style="background:rgba(52,211,153,0.08);border:1px solid rgba(52,211,153,0.2);border-radius:8px;padding:9px 11px;font-size:12px;color:#D1FAE5;line-height:1.45;">
                    Kisi event ya plan mein hissa lene par ye terms maane jayenge; kabhi-kabhi feed delay ya maintenance aa sakta hai.
                  </div>
                </div>

                <div style="background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.16);border-radius:12px;padding:14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;">
                  <div>
                    <div style="font-size:12px;font-weight:800;color:#38BDF8;margin-bottom:5px;">04 &bull; Payment Disputes &amp; Account Safety</div>
                    <div style="font-size:13px;font-weight:600;color:#F8FAFC;line-height:1.5;">Contact support for billing issues first; unjustified chargebacks or improper account sharing can cause review or suspension.</div>
                  </div>
                  <div style="background:rgba(52,211,153,0.08);border:1px solid rgba(52,211,153,0.2);border-radius:8px;padding:9px 11px;font-size:12px;color:#D1FAE5;line-height:1.45;">
                    Billing issue ke liye pehle support se sampark karein; bina wajah chargeback ya account sharing par review ya suspension ho sakta hai.
                  </div>
                </div>
              </div>
            </div>

            <!-- 3. COMPETITION & PAYOUT POLICIES -->
            <div class="card" style="border-radius:16px;padding:18px;border-left:4px solid #34D399;">
              <div class="card-head" style="margin-bottom:14px;">
                <div>
                  <h3 class="card-title" style="margin:0;font-size:17px;">Competition &amp; Payout Policies</h3>
                  <div class="muted" style="font-size:12px;margin-top:2px;">Entry limits, isolated accounts, profit payouts, claims &amp; refunds</div>
                </div>
                <span class="badge">PAYOUTS</span>
              </div>
              <div id="bp-cat-payout" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:12px;">
                <div style="background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.16);border-radius:12px;padding:14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;">
                  <div>
                    <div style="font-size:12px;font-weight:800;color:#34D399;margin-bottom:5px;">01 &bull; Entry Limits &amp; Separate Accounts</div>
                    <div style="font-size:13px;font-weight:600;color:#F8FAFC;line-height:1.5;">Free or passcode entries follow per-user limits, and each competition or challenge runs with its own separate account and standing.</div>
                  </div>
                  <div style="background:rgba(52,211,153,0.08);border:1px solid rgba(52,211,153,0.2);border-radius:8px;padding:9px 11px;font-size:12px;color:#D1FAE5;line-height:1.45;">
                    Free ya passcode entries ki set limit apply hogi, aur har competition ya challenge ka account aur ranking alag rahega.
                  </div>
                </div>

                <div style="background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.16);border-radius:12px;padding:14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;">
                  <div>
                    <div style="font-size:12px;font-weight:800;color:#34D399;margin-bottom:5px;">02 &bull; Profit-Only Payouts &amp; Base Balance</div>
                    <div style="font-size:13px;font-weight:600;color:#F8FAFC;line-height:1.5;">Base starting balance remains locked in the account; payouts apply only to eligible profit above base capital or declared rewards on active accounts.</div>
                  </div>
                  <div style="background:rgba(52,211,153,0.08);border:1px solid rgba(52,211,153,0.2);border-radius:8px;padding:9px 11px;font-size:12px;color:#D1FAE5;line-height:1.45;">
                    Base balance withdraw nahi hota; sirf active account ke base balance ke upar ka eligible profit ya declared reward payout mein count hoga.
                  </div>
                </div>

                <div style="background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.16);border-radius:12px;padding:14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;">
                  <div>
                    <div style="font-size:12px;font-weight:800;color:#34D399;margin-bottom:5px;">03 &bull; Winner Claim, Approval &amp; Refunds</div>
                    <div style="font-size:13px;font-weight:600;color:#F8FAFC;line-height:1.5;">Selected winners submit payout details after notice for verification and approval; breached accounts do not qualify for fee refunds.</div>
                  </div>
                  <div style="background:rgba(52,211,153,0.08);border:1px solid rgba(52,211,153,0.2);border-radius:8px;padding:9px 11px;font-size:12px;color:#D1FAE5;line-height:1.45;">
                    Winner select hone par notice ke baad payout details submit karni hongi aur approval ke baad payout milega; breached account par fee refund nahi hoga.
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>
<section id="view-admin" class="screen-view">
          <div id="adminLoginGate" class="galaxy-card admin-auth-shell">
            <div class="card-head">
              <h2 class="card-title">Galaxy Admin Authentication</h2>
              <span class="badge">ADMIN ONLY</span>
            </div>
            <p class="muted" style="margin-top:0;">Admin access is restricted to <strong>bharatpipsofficial@gmail.com</strong> with the Admin Password.</p>
            <div class="controls" style="flex-direction:column;gap:12px;">
              <input id="adminEmailInput" style="width:100%;padding:12px 14px;font-size:14px;" type="email" value="bharatpipsofficial@gmail.com" placeholder="bharatpipsofficial@gmail.com" autocomplete="username" />
              <input id="adminPassInput" type="password" style="width:100%;padding:12px 14px;font-size:14px;" placeholder="Enter Admin Password" autocomplete="current-password" />
              <button type="button" class="act-btn primary" data-act="admin_login">Unlock Galaxy Admin</button>
            </div>
            <div id="adminGateStatus" class="muted">Locked &bull; Enter admin email &amp; password.</div>
          </div>

          <div id="adminProtectedArea" style="display:none;gap:18px;">
            <div class="galaxy-card" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
              <div>
                <div style="font-weight:800;font-size:16px;">Super Admin Control Center</div>
                <div id="adminSessionLabel" class="muted">Authenticated</div>
              </div>
              <button type="button" class="act-btn danger" data-act="admin_logout">Lock Admin</button>
            </div>

            <div class="kpi-grid">
              <div class="kpi-card">
                <div class="muted">Total Registrations</div>
                <div id="admTotalReg" class="kpi-val num">1</div>
              </div>
              <div class="kpi-card">
                <div class="muted">New Users (24h)</div>
                <div id="admNewUsers" class="kpi-val num" style="color:#38BDF8;">1</div>
              </div>
              <div class="kpi-card">
                <div class="muted">Total Users</div>
                <div id="admTotalUsers" class="kpi-val num">1</div>
              </div>
              <div class="kpi-card">
                <div class="muted">Active Users</div>
                <div id="admActiveUsers" class="kpi-val num" style="color:#10B981;">1</div>
              </div>
            </div>

            <!-- BP Search & Cash-In / Cash-Out -->
            <div class="galaxy-card">
              <div class="card-head">
                <h2 class="card-title">User Directory (BP001+) &amp; Per-User BP Cash-In / Cash-Out</h2>
                <span class="badge">BP SEARCH</span>
              </div>
              <div class="controls">
                <input id="adminBpSearchInput" type="text" placeholder="Search by BP ID (e.g. BP001), Name, or Email" />
                <button type="button" class="act-btn primary" data-act="admin_search_bp">Search User</button>
              </div>
              <div id="adminSelectedUserBox" class="info-box" style="display:none;"></div>
              <div class="controls">
                <input id="userCashBpId" type="text" placeholder="Target BP ID (e.g. BP001)" />
                <input id="userCashAmt" type="number" min="1" placeholder="BP Amount" />
                <input id="userCashReason" type="text" placeholder="Reason / Note" />
                <button type="button" class="act-btn primary" data-act="admin_user_cash" data-kind="in">Cash In BP</button>
                <button type="button" class="act-btn danger" data-act="admin_user_cash" data-kind="out">Cash Out BP</button>
              </div>
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>BP ID</th>
                      <th>Name</th>
                      <th>Email</th>
                      <th>BP Coins</th>
                      <th>Active Comp</th>
                      <th>Status</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody id="adminUsersRows"></tbody>
                </table>
              </div>
            </div>

            <!-- Detailed Coupon Code Manager -->
            <div class="galaxy-card">
              <div class="card-head">
                <h2 class="card-title">Coupon Code Manager (Detailed Rules • Admin-Created Only)</h2>
                <span class="badge">COUPONS</span>
              </div>
              <p class="muted" style="margin-top:0;">Optional in user topups; only active admin-created coupons within usage limit &amp; expiry date are accepted.</p>
              <div class="controls">
                <input id="cpnCodeInput" type="text" placeholder="Code (e.g. BHARAT20)" />
                <select id="cpnTypeSelect">
                  <option value="percent">Bonus %</option>
                  <option value="flat">Flat BP Bonus</option>
                </select>
                <input id="cpnValInput" type="number" min="1" placeholder="Bonus Value (% or BP)" />
                <input id="cpnMinTopupInput" type="number" min="0" value="0" placeholder="Min Topup BP (0 = Any)" />
                <input id="cpnMaxInput" type="number" min="1" placeholder="Max Total Users Limit" />
                <input id="cpnExpInput" type="datetime-local" title="Valid Until" />
                <button type="button" class="act-btn primary" data-act="admin_create_coupon">Create Coupon</button>
              </div>
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Code</th>
                      <th>Bonus</th>
                      <th>Min Topup</th>
                      <th>Used / Max</th>
                      <th>Valid Until</th>
                      <th>Status</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody id="adminCouponRows"></tbody>
                </table>
              </div>
            </div>

            <!-- Competition & Rules Builder -->
            <div class="galaxy-card">
              <div class="card-head" style="flex-wrap:wrap;">
                <h2 class="card-title">Competition &amp; Rules Builder</h2>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  <button type="button" class="act-btn" style="padding:6px 10px;font-size:12px;" data-act="admin_rule_preset" data-preset="standard">Standard Preset</button>
                  <button type="button" class="act-btn" style="padding:6px 10px;font-size:12px;" data-act="admin_rule_preset" data-preset="strict">Strict Prop Preset</button>
                  <button type="button" class="act-btn" style="padding:6px 10px;font-size:12px;" data-act="admin_rule_preset" data-preset="clear">Untick All</button>
                </div>
              </div>
              <div class="controls">
                <input id="cmpNameInput" type="text" placeholder="Competition Name" />
                <input id="cmpFeeInput" type="number" min="0" value="15" placeholder="Entry Price (BP Coins)" />
                <input id="cmpCapInput" type="number" min="100" value="5000" placeholder="Account Capital ($)" />
                <select id="cmpPublishSelect">
                  <option value="true">Publish Live on Website</option>
                  <option value="false">Save as Hidden / Draft</option>
                </select>
              </div>
              <div id="propRulesBuilderGrid" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(270px,1fr));gap:10px;margin-bottom:14px;"></div>
              <div class="controls">
                <button type="button" class="act-btn primary" data-act="admin_save_competition">Save &amp; Publish Competition</button>
              </div>
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Competition</th>
                      <th>Entry BP</th>
                      <th>Capital</th>
                      <th>Active Rules</th>
                      <th>Visibility</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody id="adminCompRows"></tbody>
                </table>
              </div>
            </div>

            <!-- KYC, Topups, Payouts, Audit & Tickets -->
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:18px;">
              <div class="galaxy-card">
                <div class="card-head">
                  <h2 class="card-title">KYC Approvals</h2>
                  <span class="badge">KYC</span>
                </div>
                <div class="table-wrap">
                  <table>
                    <thead><tr><th>BP ID</th><th>Name</th><th>PAN / ID</th><th>Status</th><th>Action</th></tr></thead>
                    <tbody id="adminKycRows"></tbody>
                  </table>
                </div>
              </div>

              <div class="galaxy-card">
                <div class="card-head">
                  <h2 class="card-title">BP Topup Approvals</h2>
                  <span class="badge">TOPUP</span>
                </div>
                <div class="table-wrap">
                  <table>
                    <thead><tr><th>ID</th><th>User</th><th>UTR</th><th>BP</th><th>Coupon</th><th>Status</th><th>Action</th></tr></thead>
                    <tbody id="adminTopupRows"></tbody>
                  </table>
                </div>
              </div>

              <div class="galaxy-card">
                <div class="card-head">
                  <h2 class="card-title">BP Payout Approvals</h2>
                  <span class="badge">PAYOUT</span>
                </div>
                <div class="table-wrap">
                  <table>
                    <thead><tr><th>ID</th><th>User</th><th>BP</th><th>Destination</th><th>Status</th><th>Action</th></tr></thead>
                    <tbody id="adminPayoutRows"></tbody>
                  </table>
                </div>
              </div>

              <div class="galaxy-card">
                <div class="card-head">
                  <h2 class="card-title">Audit Logs</h2>
                  <span class="badge">TRAIL</span>
                </div>
                <div class="table-wrap">
                  <table>
                    <thead><tr><th>Action</th><th>Details</th></tr></thead>
                    <tbody id="auditRows"></tbody>
                  </table>
                </div>
              </div>

              <div class="galaxy-card" style="border-color:rgba(56,189,248,0.4);">
                <div class="card-head">
                  <h2 class="card-title">Dynamic Rules &amp; T&amp;C Manager (No Code Edit)</h2>
                  <span class="badge">LIVE CONFIG</span>
                </div>
                <div class="controls">
                  <input id="adminNewRuleTitle" type="text" placeholder="Rule / Policy Title (e.g., Max Daily Loss 4%)" />
                  <select id="adminNewRuleCategory">
                    <option value="Platform Rule">Platform Rule</option>
                    <option value="Terms & Conditions">Terms &amp; Conditions</option>
                    <option value="Privacy Policy">Privacy Policy</option>
                    <option value="Refund & Risk Policy">Refund &amp; Risk Policy</option>
                  </select>
                  <button type="button" id="adminAddRuleBtn" class="act-btn primary">Publish Rule / T&amp;C</button>
                </div>
                <div class="controls" style="margin-bottom:10px;">
                  <input id="adminNewRuleBody" type="text" style="flex:1 1 100%;" placeholder="Write rule or T&C details clearly for users..." />
                </div>
                <div id="adminCustomRulesList" class="info-box" style="margin-bottom:0;">Loading published rules &amp; T&amp;C...</div>
              </div>

              <div class="galaxy-card">
                <div class="card-head">
                  <h2 class="card-title">Platform Ops &amp; Expense Log</h2>
                  <span class="badge">OPS LEDGER</span>
                </div>
                <div class="controls">
                  <input id="opsExpName" type="text" placeholder="Item (e.g., Render / Domain / Email)" />
                  <input id="opsExpAmt" type="number" min="0" placeholder="Amount (INR)" style="max-width:150px;" />
                  <button type="button" id="opsAddExpBtn" class="act-btn primary">Log Expense</button>
                </div>
                <div id="opsExpList" class="info-box" style="margin-bottom:0;">No expenses logged yet.</div>
              </div>

              <div class="galaxy-card">
                <div class="card-head">
                  <h2 class="card-title">Support Ticket Queue</h2>
                  <span class="badge">SUPPORT</span>
                </div>
                <div class="table-wrap">
                  <table>
                    <thead><tr><th>ID</th><th>Subject</th><th>Status</th><th>Action</th></tr></thead>
                    <tbody id="adminTicketRows"></tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        
<div id="adminKycByUserIdPanel" class="card" style="margin-top:14px;border-left:4px solid #38BDF8;">
  <div class="card-head">
    <div>
      <h3 class="card-title" style="margin:0;">KYC Details Lookup by User ID</h3>
      <div class="muted" style="font-size:12px;margin-top:2px;">Enter a User ID (e.g. BP001) to view full Name, Aadhaar, PAN, Phone &amp; Instagram ID</div>
    </div>
    <span class="badge">KYC LOOKUP</span>
  </div>
  <div class="controls" style="display:flex;flex-wrap:wrap;gap:10px;margin-top:10px;">
    <input id="adminKycLookupInput" type="text" placeholder="Enter User ID (e.g. BP001)" style="flex:1;min-width:220px;padding:10px 12px;font-size:13px;" />
    <button id="adminKycLookupBtn" type="button" class="act-btn primary" style="padding:10px 16px;font-size:13px;">Search User KYC</button>
    <button id="adminKycShowAllBtn" type="button" class="act-btn" style="padding:10px 14px;font-size:13px;">All Submitted KYC</button>
  </div>
  <div id="adminKycResultCard" style="margin-top:12px;"></div>
</div>
</section>
      </main>
    </div>
  </div>

  <script>
(function () {
  if (window.__bpValidFourLeverageRuntime) return;
  window.__bpValidFourLeverageRuntime = true;

  var ITEMS = [
    ["1", "Leverage 1:1"],
    ["2", "Leverage 1:2"],
    ["5", "Leverage 1:5"],
    ["10", "Leverage 1:10"]
  ];

  function syncLev() {
    var sel = document.getElementById("levSelect");
    if (!sel) return;
    var cur = String(sel.value || "");
    var allowed = { "1": 1, "2": 1, "5": 1, "10": 1 };
    var targetVal = allowed[cur] ? cur : "10";
    if (sel.options.length !== 4) {
      sel.innerHTML = "";
      for (var i = 0; i < ITEMS.length; i++) {
        var opt = document.createElement("option");
        opt.value = ITEMS[i][0];
        opt.textContent = ITEMS[i][1];
        sel.appendChild(opt);
      }
    }
    if (sel.value !== targetVal) {
      sel.value = targetVal;
    }
  }

  document.addEventListener("DOMContentLoaded", syncLev);
  setInterval(syncLev, 1000);
})();
</script>
</body>
</html>`;

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
});

// BP_PG_BOOT_HYDRATE
void hydrateStateFromPostgres();
server.listen(port, host, () => {
  console.log(`BharatPips web app running on http://localhost:${port} (host=${host})`);
});


// auth-route-rev: 2026-12-04T21:24:17.374Z
