import nodemailer from "nodemailer";
import { createAuthSessionStore, handleAuthAction } from "./auth-routes.ts";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { BP_DESIGN_TOKENS } from "./foundation.ts";
import { handleFxRateRoute, handleCouponsRoute, handleCreateCheckoutOrder, handleVerifyCheckoutPayment } from "./razorpay.ts";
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

// BP_DOTENV_LOADER
(() => {
  const envFile = path.resolve(process.cwd(), ".env");
  if (!fs.existsSync(envFile)) return;
  for (const rawLine of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const t = rawLine.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq > 0) {
      const k = t.slice(0, eq).trim();
      const v = t.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (!process.env[k]) process.env[k] = v;
    }
  }
})();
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
// BP_PROCESS_CRASH_GUARD
process.on("uncaughtException", (err: any) => {
  console.error("[uncaughtException]", err && err.stack ? err.stack : err);
});
process.on("unhandledRejection", (reason: any) => {
  console.error("[unhandledRejection]", reason);
});

const server = http.createServer(async (req, res) => {
    if (await handleFxRateRoute(req, res)) return;
    if (await handleCouponsRoute(req, res)) return;
    if (await handleCreateCheckoutOrder(req, res)) return;
    if (await handleVerifyCheckoutPayment(req, res)) return;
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
        stAny.competitions = (Array.isArray(stAny.competitions) ? stAny.competitions : []).filter((c: any) => String(c && c.id || "") !== delId);
        stAny.competition = stAny.competitions.find((c: any) => Boolean(c && c.published)) || null;
        if (stAny.competitionLeaderboards && Object.prototype.hasOwnProperty.call(stAny.competitionLeaderboards, delId)) {
          delete stAny.competitionLeaderboards[delId];
        }
        stAny.audits.unshift({ action: "delete_competition", reason: "Removed competition " + delId });
        try {
          if (typeof loadState === "function" && typeof saveState === "function") {
            const diskSt: any = loadState();
            if (diskSt && typeof diskSt === "object") {
              diskSt.competitions = stAny.competitions;
              diskSt.competition = stAny.competition;
              if (diskSt.competitionLeaderboards && Object.prototype.hasOwnProperty.call(diskSt.competitionLeaderboards, delId)) {
                delete diskSt.competitionLeaderboards[delId];
              }
              saveState(diskSt);
            }
          }
        } catch (_e) {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, competitions: stAny.competitions, competition: stAny.competition, competitionLeaderboards: stAny.competitionLeaderboards, audits: stAny.audits }));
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
          res.end(JSON.stringify({ ok: false, error: "Competition not found or removed." }));
          return;
        }
        if (comp.published === false) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "This competition is currently unpublished." }));
          return;
        }
        const usr = getOrCreateBpUser(String(body.email || ""), String(body.name || ""));
        usr.email = String(body.email || usr.email || "").trim().toLowerCase();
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
        const accObj: any = {
          competitionId: comp.id,
          competitionName: comp.name,
          startingCapital: startCap,
          balance: startCap,
          equity: startCap,
          state: "active",
          rules: comp.rules || {}
        };
        accObj.userEmail = usr.email || "";
        accObj.bpId = usr.bpId || "";
        accObj.joinedAt = new Date().toISOString();
        usr.accountRecords = Array.isArray(usr.accountRecords) ? usr.accountRecords : [];
        usr.accountRecords.unshift(Object.assign({}, accObj));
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
      const payable = cpn ? applyCouponDiscount(amt, cpn as NonNullable<typeof cpn>) : amt;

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
        const reqObj = r.request as NonNullable<typeof r.request>;
        if (reqObj.duplicateFlag) {
          raiseFraudFlag(state.fraudFlags, {
            id: `flg_${state.fraudFlags.length + 1}`,
            profileId: state.userId,
            category: "duplicate_utr",
            severity: "high",
            detail: `Duplicate UTR ${reqObj.utr} submitted on topup ${reqObj.id}`,
          });
        }
        pushNotification(state.notifications, {
          id: `notif_${state.notifications.length + 1}`,
          profileId: state.userId,
          title: "Topup Submitted",
          body: `UTR ${reqObj.utr} submitted for ${reqObj.claimedAmount.toString()} BPC.`,
        });
      }
    } else if (action === "approve_topup") {
      const reqId = String(body.requestId || "");
      const target = topupsBig.find((t) => t.id === reqId);
      if (!target) {
        ok = false;
        error = "Topup request not found";
      } else {
        const topupItem = target as NonNullable<typeof target>;
        const cpn = couponsBig.find((c) => c.id === topupItem.couponId);
        const r = approveTopupRequest({
          request: topupItem,
          approvedAmount: topupItem.claimedAmount,
          idempotencyKey: `approve_${topupItem.id}`,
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
            profileId: topupItem.profileId,
            title: "Topup Approved",
            body: `Credited ${topupItem.claimedAmount.toString()} BPC for UTR ${topupItem.utr}.`,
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
        const topupItem = target as NonNullable<typeof target>;
        const cpn = couponsBig.find((c) => c.id === topupItem.couponId);
        const r = rejectTopupRequest({
          request: topupItem,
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
            profileId: topupItem.profileId,
            title: "Topup Rejected",
            body: `UTR ${topupItem.utr} was rejected.`,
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
        const accObj = r.account as NonNullable<typeof r.account>;
        state.accountStates[accObj.id] = {
          id: accObj.id,
          startingBalance: rulesBig.startingBalance.toString(),
          balance: accObj.balance.toString(),
          equity: accObj.equity.toString(),
          highWaterMark: accObj.highWaterMark.toString(),
          dailyStartEquity: accObj.dailyStartEquity.toString(),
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
      const pos = posBig.find((p) => p.id === String(body.tradeId || "")) as typeof posBig[number] | undefined;
      if (!pos) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Position not found" }));
        return;
      }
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
          position: pos!,
          closePrice: state.btcPrice,
          idempotencyKey: `close_${pos!.id}`,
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
      const tkt = state.tickets.find((t) => t.id === String(body.ticketId || "")) as typeof state.tickets[number] | undefined;
      if (!tkt) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Ticket not found" }));
        return;
      }
      if (!tkt) {
        ok = false;
        error = "Ticket not found";
      } else {
        updateSupportTicketStatus(tkt!, "resolved", String(body.adminNote || "Resolved by admin"));
        pushNotification(state.notifications, {
          id: `notif_${state.notifications.length + 1}`,
          profileId: tkt!.profileId,
          title: "Support Ticket Resolved",
          body: `Ticket #${tkt!.id} (${tkt!.subject}) has been resolved.`,
        });
      }
    } else if (action === "mark_notif_read") {
      markNotificationRead(state.notifications, String(body.notificationId || ""), state.userId);
    } else if (action === "resolve_fraud_flag") {
      const flg = state.fraudFlags.find((f) => f.id === String(body.flagId || "")) as typeof state.fraudFlags[number] | undefined;
      if (!flg) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Fraud flag not found" }));
        return;
      }
      if (!flg) {
        ok = false;
        error = "Fraud flag not found";
      } else {
        resolveFraudFlag(flg!, {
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
          <span id="balBadge" class="badge num" style="display:none;">0 BP ($0)</span>
          <div class="card" style="max-width:820px;width:100%;">
            <div class="card-head" style="flex-wrap:wrap;gap:10px;">
              <div>
                <h2 class="card-title">Wallet &amp; Credits</h2>
                <div id="bp-wlt-sub" class="muted" style="font-size:12px;">1 BP = $1 ? Instant credit after payment confirmation</div>
              </div>
              <span id="bp-wlt-bal-pill" class="badge num">Balance: 0 BP ($0.00)</span>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px;">
              <button type="button" class="act-btn" data-bp-quick="50">50 BP ($50)</button>
              <button type="button" class="act-btn" data-bp-quick="100">100 BP ($100)</button>
              <button type="button" class="act-btn" data-bp-quick="250">250 BP ($250)</button>
              <button type="button" class="act-btn" data-bp-quick="500">500 BP ($500)</button>
            </div>
            <div class="controls">
              <input id="bp-wlt-amt" type="number" min="1" step="1" value="100" placeholder="Amount in BP (1 BP = $1)" />
              <input id="bp-wlt-cpn" type="text" placeholder="Coupon Code" style="text-transform:uppercase;" />
              <button type="button" id="bp-wlt-apply-cpn" class="act-btn">Apply Coupon</button>
              <button type="button" id="bp-wlt-clear-cpn" class="act-btn" style="display:none;">Remove</button>
            </div>
            <div class="info-box" style="display:grid;gap:7px;">
              <div style="display:flex;justify-content:space-between;"><span class="muted">Exchange Rate</span><span id="bp-wlt-rate" class="num">1$ = Rs. 92.00</span></div>
              <div style="display:flex;justify-content:space-between;"><span class="muted">BP Value (1 BP = $1)</span><span id="bp-wlt-bp-summary" class="num">100 BP ($100.00)</span></div>
              <div style="display:flex;justify-content:space-between;"><span class="muted">Base INR Amount</span><span id="bp-wlt-base-inr" class="num">Rs. 9200.00</span></div>
              <div style="display:flex;justify-content:space-between;"><span class="muted">Coupon Discount / Bonus</span><span id="bp-wlt-disc" class="num" style="color:#38BDF8;">None</span></div>
              <div style="display:flex;justify-content:space-between;"><span class="muted">Other Charge (2.5%)</span><span id="bp-wlt-charge" class="num" style="color:#FBBF24;">Rs. 230.00</span></div>
              <div style="display:flex;justify-content:space-between;padding-top:8px;border-top:1px solid rgba(148,163,184,0.16);font-size:16px;font-weight:800;">
                <span>Total Payable</span><span id="bp-wlt-total" class="num">Rs. 9430.00</span>
              </div>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
              <div id="bp-wlt-status" class="muted" style="font-size:12.5px;">Ready for instant checkout.</div>
              <button type="button" id="bp-wlt-pay-btn" class="act-btn primary">Proceed to Payment</button>
            </div>
          </div>
          <div class="card" style="max-width:820px;width:100%;">
            <div class="card-head">
              <h3 class="card-title" style="font-size:15px;">BP Credit Activity</h3>
              <span class="badge">1 BP = $1</span>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Time</th><th>Type</th><th>Credited BP</th><th>Paid (INR)</th><th>Ref / Note</th></tr></thead>
                <tbody id="bp-wlt-activity-rows"></tbody>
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
                  <option value="bonus">Bonus</option>
                  <option value="off">Off</option>
                </select>
                <input id="cpnValInput" type="number" min="1" step="0.01" placeholder="Enter Number" />
                <select id="cpnUnitSelect">
                  <option value="percent">% (Percent)</option>
                  <option value="rs">Rs. (Rupees)</option>
                </select>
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
      let authChallengeId = "";
      let toastTimer = null;
      let selectedPair = "BTCUSDT";
      let selectedTf = "1m";
      let selectedRankingCompId = "";
      let klineWs = null;

      // Session persistence: once logged in, stays logged in across reloads until Sign Out
      let isSignedIn = localStorage.getItem("bp_signed_in") === "1";
      let currentUserEmail = localStorage.getItem("bp_user_email") || "";
      let currentUserBpId = localStorage.getItem("bp_user_id") || "";

      const candleCache = {};
      let viewOffset = 0;
      let visibleCandleCount = 48;
      let isDraggingChart = false;
      let dragStartX = 0;
      let dragStartOffset = 0;
      let hoverMouseX = null;
      let hoverMouseY = null;

      const pairConfig = {
        BTCUSDT: { label: "BTC/USD", short: "BTC", binance: "btcusdt", seed: 95000 },
        ETHUSDT: { label: "ETH/USD", short: "ETH", binance: "ethusdt", seed: 3450 },
        SOLUSDT: { label: "SOL/USD", short: "SOL", binance: "solusdt", seed: 215 },
        BNBUSDT: { label: "BNB/USD", short: "BNB", binance: "bnbusdt", seed: 640 },
        XRPUSDT: { label: "XRP/USD", short: "XRP", binance: "xrpusdt", seed: 2.35 }
      };

      const pairPrices = {
        BTCUSDT: 95000,
        ETHUSDT: 3450,
        SOLUSDT: 215,
        BNBUSDT: 640,
        XRPUSDT: 2.35
      };

      const tfMsMap = {
        "1m": 60000,
        "5m": 300000,
        "15m": 900000,
        "1h": 3600000,
        "4h": 14400000
      };

      const propRuleCatalog = [
        { key: "dailyDd", label: "Daily Drawdown Limit", unit: "%", defaultVal: 5, hasDollar: true, defaultDollar: 250 },
        { key: "maxDd", label: "Max Total Drawdown", unit: "%", defaultVal: 10, hasDollar: true, defaultDollar: 500 },
        { key: "profitTarget", label: "Profit Target", unit: "%", defaultVal: 10, hasDollar: true, defaultDollar: 500 },
        { key: "trailingDd", label: "Trailing Drawdown", unit: "%", defaultVal: 6, hasDollar: true, defaultDollar: 300 },
        { key: "minTradingDays", label: "Minimum Trading Days", unit: "days", defaultVal: 3, hasDollar: false },
        { key: "maxTradingDays", label: "Challenge Duration", unit: "days", defaultVal: 30, hasDollar: false },
        { key: "maxLeverage", label: "Max Leverage Limit (1:X)", unit: "x", defaultVal: 25, hasDollar: false },
        { key: "maxPositionUsd", label: "Max Position Size ($)", unit: "$", defaultVal: 25000, hasDollar: false },
        { key: "maxOpenTrades", label: "Max Open Trades", unit: "trades", defaultVal: 5, hasDollar: false },
        { key: "consistencyPct", label: "Consistency Max Day Share", unit: "%", defaultVal: 40, hasDollar: false },
        { key: "minHoldSec", label: "Min Trade Hold Time", unit: "sec", defaultVal: 30, hasDollar: false },
        { key: "payoutSplitPct", label: "Trader Profit Split", unit: "%", defaultVal: 80, hasDollar: false },
        { key: "noNewsTrading", label: "No High-Impact News Trading", unit: "flag", defaultVal: 1, hasDollar: false },
        { key: "noWeekendHolding", label: "No Weekend Holding", unit: "flag", defaultVal: 1, hasDollar: false }
      ];

      let currentState = {
        btcPrice: 95000,
        unreadNotifications: 1,
        wallet: { balanceBpc: 0, ledger: [] },
        competition: null,
        competitions: [],
        competitionLeaderboards: {},
        coupons: [],
        payoutRequests: [],
        users: [],
        tradingAccount: { balance: 0, equity: 0, state: "inactive", competitionId: null },
        positions: [],
        tickets: [],
        notifications: [
          { id: "notif_init", title: "BharatPips Ready", body: "1 BP Coin = $1. Live P&L and instant rule breach protection active.", read: false }
        ],
        topupRequests: [],
        audits: [],
        fraudFlags: []
      };

      function updateAdminNavVisibility() {
        const navAdmin = document.getElementById("nav-admin");
        const isAdminAccount = isSignedIn && String(currentUserEmail || "").toLowerCase() === "bharatpipsofficial@gmail.com";
        if (navAdmin) {
          navAdmin.style.display = isAdminAccount ? "block" : "none";
        }
        if (!isAdminAccount && document.getElementById("view-admin") && document.getElementById("view-admin").style.display === "grid") {
          selectMenuItem("trade");
        }
      }

      function syncEntryAuthModal() {
        const modal = document.getElementById("entryAuthModal");
        if (!modal) return;
        modal.style.display = isSignedIn ? "none" : "flex";
        updateAdminNavVisibility();
      }

      function getSeriesKey(pair, tf) {
        return String(pair || "BTCUSDT") + "_" + String(tf || "1m");
      }

      function getActiveSeries() {
        const key = getSeriesKey(selectedPair, selectedTf);
        if (!Array.isArray(candleCache[key])) candleCache[key] = [];
        return candleCache[key];
      }

      function getActiveUser() {
        const list = currentState.users || [];
        return list.find(function (u) {
          return String(u.email || "").toLowerCase() === String(currentUserEmail || "").toLowerCase() || (currentUserBpId && u.bpId === currentUserBpId);
        }) || null;
      }

      function getActiveCompetitionAccount() {
        const usr = getActiveUser();
        if (usr && usr.activeCompetition && usr.activeCompetition.competitionId) {
          return usr.activeCompetition;
        }
        if (currentState.tradingAccount && currentState.tradingAccount.competitionId && currentState.tradingAccount.state !== "inactive") {
          return currentState.tradingAccount;
        }
        return null;
      }

      function showToast(msg, isError) {
        const el = document.getElementById("toast");
        if (!el) return;
        if (toastTimer) clearTimeout(toastTimer);
        el.style.display = "block";
        el.style.borderColor = isError ? "#EF4444" : "#10B981";
        el.textContent = String(msg || "");
        toastTimer = setTimeout(function () {
          el.style.display = "none";
        }, 3200);
      }

      function formatPairPrice(pair, val) {
        const n = Number(val || 0);
        if (pair === "XRPUSDT") return "$" + n.toFixed(4);
        if (n >= 1000) return "$" + n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        return "$" + n.toFixed(2);
      }

      function toggleSidebar() {
        const sb = document.getElementById("sidebar");
        const bd = document.getElementById("sidebarBackdrop");
        if (!sb || !bd) return;
        const open = sb.classList.toggle("open");
        if (open) bd.classList.add("open");
        else bd.classList.remove("open");
      }

      function closeSidebar() {
        const sb = document.getElementById("sidebar");
        const bd = document.getElementById("sidebarBackdrop");
        if (sb) sb.classList.remove("open");
        if (bd) bd.classList.remove("open");
      }

      const menuLabels = {
        overview: "OVERVIEW",
        dashboard: "DASHBOARD",
        trade: "CHART & TRADE",
        competitions: "COMPETITIONS",
        wallet: "WALLET & PAYOUTS",
        auth: "KYC",
        ranking: "RANKING",
        tickets: "TICKETS & ALERTS",
        settings: "SETTINGS",
        admin: "GALAXY ADMIN"
      };

      function selectMenuItem(key) {
        if (key === "admin" && String(currentUserEmail || "").toLowerCase() !== "bharatpipsofficial@gmail.com") {
          key = "overview";
        }
        const targetKey = menuLabels[key] ? key : "overview";
        Object.keys(menuLabels).forEach(function (k) {
          const view = document.getElementById("view-" + k);
          if (view) view.style.display = (k === targetKey) ? "grid" : "none";
          const navBtn = document.getElementById("nav-" + k);
          if (navBtn) {
            if (k === targetKey) navBtn.classList.add("active");
            else navBtn.classList.remove("active");
          }
        });
        const badge = document.getElementById("screenTitleBadge");
        if (badge) {
          badge.textContent = "";
          const dot = document.createElement("span");
          dot.className = "live-dot";
          badge.appendChild(dot);
          badge.appendChild(document.createTextNode(menuLabels[targetKey]));
        }
        closeSidebar();
        if (targetKey === "trade") {
          requestAnimationFrame(function () {
            drawBtcChart();
          });
        }
      }

      function buildPropRulesBuilder() {
        const grid = document.getElementById("propRulesBuilderGrid");
        if (!grid || grid.children.length > 0) return;
        propRuleCatalog.forEach(function (r) {
          const box = document.createElement("div");
          box.className = "info-box";
          box.style.marginBottom = "0";
          box.style.padding = "10px 12px";

          const topRow = document.createElement("label");
          topRow.style.display = "flex";
          topRow.style.alignItems = "center";
          topRow.style.gap = "8px";
          topRow.style.cursor = "pointer";
          topRow.style.fontWeight = "700";
          topRow.style.fontSize = "13px";

          const chk = document.createElement("input");
          chk.type = "checkbox";
          chk.id = "rule_chk_" + r.key;
          chk.checked = (r.key === "dailyDd" || r.key === "maxDd" || r.key === "profitTarget");
          chk.style.flex = "0 0 auto";
          chk.style.width = "16px";
          chk.style.height = "16px";

          topRow.appendChild(chk);
          topRow.appendChild(document.createTextNode(r.label));
          box.appendChild(topRow);

          if (r.unit !== "flag") {
            const valRow = document.createElement("div");
            valRow.style.display = "flex";
            valRow.style.gap = "6px";
            valRow.style.marginTop = "8px";

            const inp = document.createElement("input");
            inp.type = "number";
            inp.id = "rule_val_" + r.key;
            inp.value = String(r.defaultVal);
            inp.placeholder = r.unit;
            inp.style.padding = "6px 8px";
            valRow.appendChild(inp);

            if (r.hasDollar) {
              const inpUsd = document.createElement("input");
              inpUsd.type = "number";
              inpUsd.id = "rule_usd_" + r.key;
              inpUsd.value = String(r.defaultDollar || 0);
              inpUsd.placeholder = "$ Limit";
              inpUsd.style.padding = "6px 8px";
              valRow.appendChild(inpUsd);
            }
            box.appendChild(valRow);
          }
          grid.appendChild(box);
        });
      }

      // Live P&L calculation: reflects market movement immediately on open trades
      function computeLivePnl(pos, livePrice) {
        const entry = Number(pos.entryPrice || livePrice || 0);
        const qty = Number(pos.qty || 1);
        const lev = Number(pos.leverage || 10);
        const diff = String(pos.side || "").toLowerCase() === "sell" ? (entry - livePrice) : (livePrice - entry);
        return Number((diff * qty * Math.max(1, lev * 0.1)).toFixed(2));
      }

      // Rule Breach & Equity Protection: if any enabled rule is touched/breached, mark BREACHED and keep equity >= $0.00 (never negative)
      function recalculateAllTrades() {
        const btcNow = Number(pairPrices.BTCUSDT || 95000);
        currentState.btcPrice = btcNow;

        const activeAcc = getActiveCompetitionAccount();
        let unrealized = 0;
        let openCount = 0;

        if (!activeAcc) {
          if (document.getElementById("ovBtc")) document.getElementById("ovBtc").textContent = formatPairPrice("BTCUSDT", btcNow);
          if (document.getElementById("kpiBtc")) document.getElementById("kpiBtc").textContent = formatPairPrice("BTCUSDT", btcNow);
          if (document.getElementById("ovEquity")) document.getElementById("ovEquity").textContent = "$0.00";
          if (document.getElementById("kpiEquity")) document.getElementById("kpiEquity").textContent = "$0.00";
          if (document.getElementById("kpiPos")) document.getElementById("kpiPos").textContent = "0 ($0.00)";
          return;
        }

        const accCompId = activeAcc.competitionId;
        const startCap = Math.max(1, Number(activeAcc.startingCapital || activeAcc.balance || 5000));
        const rules = activeAcc.rules || {};

        (currentState.positions || []).forEach(function (p) {
          if (p.competitionId === accCompId && p.status === "open") {
            const px = Number(pairPrices[p.pair || "BTCUSDT"] || btcNow);
            p.pnl = computeLivePnl(p, px);
            unrealized += p.pnl;
            openCount += 1;

            const sl = Number(p.sl || 0);
            const tp = Number(p.tp || 0);
            if (sl > 0 && ((p.side === "buy" && px <= sl) || (p.side === "sell" && px >= sl))) {
              p.status = "closed (SL)";
              activeAcc.balance = Number((Number(activeAcc.balance || startCap) + p.pnl).toFixed(2));
            } else if (tp > 0 && ((p.side === "buy" && px >= tp) || (p.side === "sell" && px <= tp))) {
              p.status = "closed (TP)";
              activeAcc.balance = Number((Number(activeAcc.balance || startCap) + p.pnl).toFixed(2));
            }
          }
        });

        const baseBal = Number(activeAcc.balance ?? startCap);
        let rawEq = Number((baseBal + unrealized).toFixed(2));

        // Check if any ticked rule is touched/broken
        let breachReason = "";
        const lossFromStart = Math.max(0, startCap - rawEq);
        const lossPct = (lossFromStart / startCap) * 100;
        const gainFromStart = Math.max(0, rawEq - startCap);
        const gainPct = (gainFromStart / startCap) * 100;

        if (activeAcc.state === "active") {
          if (rules.maxDd && rules.maxDd.enabled && (lossPct >= Number(rules.maxDd.value || 10) || (Number(rules.maxDd.dollar || 0) > 0 && lossFromStart >= Number(rules.maxDd.dollar)))) {
            breachReason = "Max Drawdown rule reached";
          } else if (rules.dailyDd && rules.dailyDd.enabled && (lossPct >= Number(rules.dailyDd.value || 5) || (Number(rules.dailyDd.dollar || 0) > 0 && lossFromStart >= Number(rules.dailyDd.dollar)))) {
            breachReason = "Daily Drawdown rule reached";
          } else if (rules.trailingDd && rules.trailingDd.enabled && (lossPct >= Number(rules.trailingDd.value || 6) || (Number(rules.trailingDd.dollar || 0) > 0 && lossFromStart >= Number(rules.trailingDd.dollar)))) {
            breachReason = "Trailing Drawdown rule reached";
          } else if (rules.profitTarget && rules.profitTarget.enabled && (gainPct >= Number(rules.profitTarget.value || 10) || (Number(rules.profitTarget.dollar || 0) > 0 && gainFromStart >= Number(rules.profitTarget.dollar)))) {
            activeAcc.state = "passed";
            showToast("Profit Target Achieved — Account Passed!", false);
          }

          if (breachReason) {
            activeAcc.state = "breached";
            (currentState.positions || []).forEach(function (p) {
              if (p.competitionId === accCompId && p.status === "open") {
                p.status = "closed (BREACH)";
              }
            });
            showToast("Rule Breached: " + breachReason + " (Account Locked)", true);
          }
        }

        // Never allow equity to drop below $0.00
        const safeEq = Math.max(0, rawEq);
        activeAcc.equity = safeEq;

        const usr = getActiveUser();
        if (usr && accCompId) {
          const lbs = currentState.competitionLeaderboards = currentState.competitionLeaderboards || {};
          const list = Array.isArray(lbs[accCompId]) ? lbs[accCompId] : [];
          const pnlPct = Number((((safeEq - startCap) / startCap) * 100).toFixed(2));
          const ddPct = Number((Math.min(100, (Math.max(0, startCap - safeEq) / startCap) * 100)).toFixed(2));
          const idx = list.findIndex(function (r) { return r.bpId === usr.bpId; });
          const row = {
            bpId: usr.bpId,
            displayName: (usr.name || "Trader") + " (" + usr.bpId + ")",
            pnlPct,
            maxDrawdownPctUsed: ddPct,
            equity: safeEq,
            state: activeAcc.state || "active"
          };
          if (idx >= 0) list[idx] = row;
          else list.push(row);
          list.sort(function (a, b) { return Number(b.pnlPct || 0) - Number(a.pnlPct || 0); });
          list.forEach(function (r, i) { r.rank = i + 1; });
          lbs[accCompId] = list;
        }

        if (document.getElementById("ovBtc")) document.getElementById("ovBtc").textContent = formatPairPrice("BTCUSDT", btcNow);
        if (document.getElementById("kpiBtc")) document.getElementById("kpiBtc").textContent = formatPairPrice("BTCUSDT", btcNow);
        if (document.getElementById("ovEquity")) document.getElementById("ovEquity").textContent = "$" + safeEq.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        if (document.getElementById("kpiEquity")) document.getElementById("kpiEquity").textContent = "$" + safeEq.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        if (document.getElementById("kpiPos")) {
          document.getElementById("kpiPos").textContent = openCount + " (" + (unrealized >= 0 ? "+" : "") + "$" + unrealized.toFixed(2) + ")";
        }
      }

      function renderMarketStrips() {
        ["ovMarketStrip", "dashMarketStrip"].forEach(function (containerId) {
          const box = document.getElementById(containerId);
          if (!box) return;
          box.textContent = "";
          Object.keys(pairConfig).forEach(function (pKey) {
            const meta = pairConfig[pKey];
            const px = pairPrices[pKey] || meta.seed;
            const item = document.createElement("button");
            item.type = "button";
            item.className = "act-btn";
            item.style.display = "flex";
            item.style.justifyContent = "space-between";
            item.style.alignItems = "center";
            item.style.padding = "10px 12px";
            item.setAttribute("data-switch-pair", pKey);

            const left = document.createElement("span");
            left.style.fontWeight = "800";
            left.textContent = meta.label;

            const right = document.createElement("span");
            right.className = "num";
            right.style.color = "#10B981";
            right.textContent = formatPairPrice(pKey, px);

            item.appendChild(left);
            item.appendChild(right);
            box.appendChild(item);
          });
        });
      }

      function applyRealTick(pair, price, candleTimeMs, openVal, highVal, lowVal) {
        const px = Number(price);
        if (!isFinite(px) || px <= 0) return;
        pairPrices[pair] = px;

        recalculateAllTrades();
        renderMarketStrips();
        renderTradesTable();

        if (pair === selectedPair) {
          const series = getActiveSeries();
          const bucketMs = tfMsMap[selectedTf] || 60000;
          const activeBucket = candleTimeMs
            ? Math.floor(Number(candleTimeMs) / bucketMs) * bucketMs
            : Math.floor(Date.now() / bucketMs) * bucketMs;

          if (!series.length) {
            series.push({ t: activeBucket, o: openVal || px, h: highVal || px, l: lowVal || px, c: px });
          } else {
            const last = series[series.length - 1];
            const lastBucket = Math.floor(Number(last.t) / bucketMs) * bucketMs;
            if (activeBucket > lastBucket) {
              const newOpen = openVal != null ? Number(openVal) : Number(last.c);
              series.push({
                t: activeBucket,
                o: newOpen,
                h: highVal != null ? Math.max(newOpen, Number(highVal), px) : Math.max(newOpen, px),
                l: lowVal != null ? Math.min(newOpen, Number(lowVal), px) : Math.min(newOpen, px),
                c: px
              });
              if (series.length > 180) series.shift();
            } else {
              if (openVal != null) last.o = Number(openVal);
              last.c = px;
              last.h = highVal != null ? Math.max(Number(last.h), Number(highVal), px) : Math.max(Number(last.h), px);
              last.l = lowVal != null ? Math.min(Number(last.l), Number(lowVal), px) : Math.min(Number(last.l), px);
            }
          }

          const meta = pairConfig[pair] || { label: pair };
          if (document.getElementById("btcBadge")) {
            document.getElementById("btcBadge").textContent = meta.label + " " + formatPairPrice(pair, px);
          }
          drawBtcChart();
        }
      }

      function connectKlineStream() {
        if (klineWs) {
          try { klineWs.close(); } catch (e) {}
          klineWs = null;
        }
        const cfg = pairConfig[selectedPair] || pairConfig.BTCUSDT;
        const tfNow = selectedTf;
        const pairNow = selectedPair;
        try {
          const ws = new WebSocket("wss://stream.binance.com:9443/ws/" + cfg.binance + "@kline_" + tfNow);
          klineWs = ws;
          ws.onopen = function () {
            const fb = document.getElementById("feedSourceBadge");
            if (fb) fb.textContent = "FEED: BINANCE LIVE (" + tfNow + ")";
          };
          ws.onmessage = function (ev) {
            if (pairNow !== selectedPair || tfNow !== selectedTf) return;
            try {
              const msg = JSON.parse(ev.data);
              const k = msg && msg.k;
              if (k) {
                applyRealTick(pairNow, Number(k.c), Number(k.t), Number(k.o), Number(k.h), Number(k.l));
              }
            } catch (err) {}
          };
        } catch (e) {}
      }

      async function fetchLiveCandles() {
        const pairReq = selectedPair;
        const tfReq = selectedTf;
        try {
          const sym = (pairConfig[pairReq] || pairConfig.BTCUSDT).binance.toUpperCase();
          const bRes = await fetch("https://api.binance.com/api/v3/klines?symbol=" + encodeURIComponent(sym) + "&interval=" + encodeURIComponent(tfReq) + "&limit=120");
          if (bRes.ok) {
            const klines = await bRes.json();
            if (Array.isArray(klines) && klines.length > 0 && pairReq === selectedPair && tfReq === selectedTf) {
              const parsed = klines.map(function (k) {
                return { t: Number(k[0]), o: Number(k[1]), h: Number(k[2]), l: Number(k[3]), c: Number(k[4]) };
              });
              candleCache[getSeriesKey(pairReq, tfReq)] = parsed;
              pairPrices[pairReq] = parsed[parsed.length - 1].c;
              const fb = document.getElementById("feedSourceBadge");
              if (fb) fb.textContent = "FEED: BINANCE " + tfReq.toUpperCase();
              recalculateAllTrades();
              renderMarketStrips();
              renderTradesTable();
              drawBtcChart();
              return;
            }
          }
        } catch (e) {}
      }

      async function fetchAllPairTickers() {
        try {
          const res = await fetch("https://api.binance.com/api/v3/ticker/price");
          if (!res.ok) return;
          const rows = await res.json();
          if (!Array.isArray(rows)) return;
          rows.forEach(function (r) {
            if (r && pairPrices[r.symbol] != null) {
              const p = Number(r.price);
              if (isFinite(p) && p > 0) pairPrices[r.symbol] = p;
            }
          });
          recalculateAllTrades();
          renderMarketStrips();
          renderTradesTable();
        } catch (e) {}
      }

      function drawBtcChart() {
        const canvas = document.getElementById("btcChart");
        if (!canvas) return;
        const series = getActiveSeries();
        const p = Number(pairPrices[selectedPair] || 95000);
        const bucketMs = tfMsMap[selectedTf] || 60000;
        const nowBucket = Math.floor(Date.now() / bucketMs) * bucketMs;

        if (!series.length) {
          let cur = p;
          for (let i = 79; i >= 0; i--) {
            const t = nowBucket - i * bucketMs;
            const d = (Math.random() - 0.49) * (p * 0.0012);
            const o = Number(cur.toFixed(4));
            const c = Number(Math.max(0.0001, o + d).toFixed(4));
            const h = Number((Math.max(o, c) + Math.abs(d) * 0.45).toFixed(4));
            const l = Number((Math.max(0.0001, Math.min(o, c) - Math.abs(d) * 0.45)).toFixed(4));
            series.push({ t: t, o: o, h: h, l: l, c: c });
            cur = c;
          }
        }

        const total = series.length;
        const count = Math.max(12, Math.min(total, visibleCandleCount));
        const maxOffset = Math.max(0, total - count);
        viewOffset = Math.max(0, Math.min(maxOffset, viewOffset));
        const endIdx = total - viewOffset;
        const startIdx = Math.max(0, endIdx - count);
        const visible = series.slice(startIdx, endIdx);
        if (!visible.length) return;

        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        const rectW = canvas.getBoundingClientRect().width;
        const w = canvas.width = Math.max(320, Math.floor(rectW || 720));
        const h = canvas.height = 320;
        ctx.clearRect(0, 0, w, h);

        const padLeft = 14, padRight = 88, padTop = 32, padBottom = 26;
        const plotW = Math.max(120, w - padLeft - padRight);
        const plotH = Math.max(90, h - padTop - padBottom);

        let minLow = Infinity, maxHigh = -Infinity;
        visible.forEach(function (c) {
          if (c.l < minLow) minLow = c.l;
          if (c.h > maxHigh) maxHigh = c.h;
        });
        const padRange = Math.max((maxHigh - minLow) * 0.1, maxHigh * 0.00035);
        minLow -= padRange;
        maxHigh += padRange;
        const span = Math.max(0.00001, maxHigh - minLow);
        function yOf(val) { return padTop + ((maxHigh - val) / span) * plotH; }

        ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
        ctx.fillStyle = "#94A3B8";
        ctx.font = "11px JetBrains Mono, monospace";
        for (let g = 0; g <= 4; g++) {
          const gy = Math.floor(padTop + (plotH * g) / 4);
          const gVal = maxHigh - (span * g) / 4;
          ctx.beginPath();
          ctx.moveTo(padLeft, gy);
          ctx.lineTo(w - padRight, gy);
          ctx.stroke();
          ctx.fillText(formatPairPrice(selectedPair, gVal), w - padRight + 6, gy + 4);
        }

        const stepX = plotW / Math.max(1, visible.length);
        const bodyW = Math.max(3, Math.min(16, Math.floor(stepX * 0.68)));
        visible.forEach(function (c, idx) {
          const cx = padLeft + idx * stepX + stepX / 2;
          const color = c.c >= c.o ? "#10B981" : "#EF4444";
          ctx.strokeStyle = color;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.moveTo(cx, yOf(c.h));
          ctx.lineTo(cx, yOf(c.l));
          ctx.stroke();
          const yOpen = yOf(c.o), yClose = yOf(c.c);
          ctx.fillStyle = color;
          ctx.fillRect(Math.round(cx - bodyW / 2), Math.round(Math.min(yOpen, yClose)), bodyW, Math.max(2, Math.round(Math.abs(yClose - yOpen))));
        });

        const latestCandle = series[series.length - 1];
        const liveY = Math.max(padTop, Math.min(padTop + plotH, yOf(latestCandle.c)));
        const liveBull = latestCandle.c >= latestCandle.o;
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = liveBull ? "#10B981" : "#EF4444";
        ctx.beginPath();
        ctx.moveTo(padLeft, liveY);
        ctx.lineTo(w - padRight, liveY);
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = liveBull ? "#10B981" : "#EF4444";
        ctx.fillRect(w - padRight + 2, liveY - 9, padRight - 4, 18);
        ctx.fillStyle = "#03150E";
        ctx.font = "bold 11px JetBrains Mono, monospace";
        ctx.fillText(formatPairPrice(selectedPair, latestCandle.c), w - padRight + 5, liveY + 4);

        let inspected = visible[visible.length - 1];
        if (hoverMouseX != null && hoverMouseY != null && hoverMouseX >= padLeft && hoverMouseX <= w - padRight) {
          const hoverIdx = Math.max(0, Math.min(visible.length - 1, Math.floor((hoverMouseX - padLeft) / stepX)));
          inspected = visible[hoverIdx];
        }
        const meta = pairConfig[selectedPair] || { label: selectedPair };
        ctx.fillStyle = "#E2E8F0";
        ctx.font = "bold 12px JetBrains Mono, monospace";
        ctx.fillText(
          meta.label + " [" + selectedTf + "] O:" + formatPairPrice(selectedPair, inspected.o) +
          " H:" + formatPairPrice(selectedPair, inspected.h) + " L:" + formatPairPrice(selectedPair, inspected.l) +
          " C:" + formatPairPrice(selectedPair, inspected.c),
          padLeft, 18
        );
      }

      const chartCanvas = document.getElementById("btcChart");
      if (chartCanvas) {
        chartCanvas.addEventListener("mousedown", function (e) { isDraggingChart = true; dragStartX = e.clientX; dragStartOffset = viewOffset; });
        
/* BP_CLICK_AND_SYNC_GUARD_V1 */
(function installBharatPipsClickAndSyncGuard() {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if ((window as unknown as { __bpClickSyncGuardInstalled?: boolean }).__bpClickSyncGuardInstalled) return;
  (window as unknown as { __bpClickSyncGuardInstalled?: boolean }).__bpClickSyncGuardInstalled = true;

  const inflightKeys = new Set<string>();

  function makeActionKey(el: Element | null, ev: Event): string {
    const id = el?.getAttribute("id") || "";
    const testId = el?.getAttribute("data-testid") || "";
    const action = el?.getAttribute("data-action") || el?.getAttribute("data-gnav") || "";
    const txt = String((el as HTMLElement | null)?.textContent || "").trim().slice(0, 40);
    return [ev.type, id, testId, action, txt].join("|");
  }

  document.addEventListener(
    "click",
    (ev) => {
      const target = ev.target instanceof Element ? ev.target.closest("button, [role='button'], a[data-action]") : null;
      if (!target) return;
      const htmlEl = target as HTMLButtonElement;
      if (htmlEl.disabled || htmlEl.dataset.bpBusy === "1") {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return;
      }
      const key = makeActionKey(target, ev);
      if (key && key !== "click||||" && inflightKeys.has(key)) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return;
      }
      if (key && key !== "click||||") {
        inflightKeys.add(key);
        htmlEl.dataset.bpBusy = "1";
        setTimeout(() => {
          inflightKeys.delete(key);
          delete htmlEl.dataset.bpBusy;
        }, 650);
      }
    },
    true
  );

  document.addEventListener(
    "submit",
    (ev) => {
      const form = ev.target instanceof HTMLFormElement ? ev.target : null;
      if (!form) return;
      if (form.dataset.bpSubmitting === "1") {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return;
      }
      form.dataset.bpSubmitting = "1";
      const submitBtns = Array.from(form.querySelectorAll("button[type='submit'], button:not([type])")) as HTMLButtonElement[];
      submitBtns.forEach((b) => { b.disabled = true; });
      setTimeout(() => {
        delete form.dataset.bpSubmitting;
        submitBtns.forEach((b) => { b.disabled = false; });
      }, 900);
    },
    true
  );
})();


/* BP_KYC_OTP_PAYOUT_GUARD_V1 */
export interface BpPayoutEligibilityInput {
  kycStatus?: string;
  accountStatus?: string;
  startingBalance?: number;
  currentBalance?: number;
  requestedAmount?: number;
  upiId?: string;
}

export function bpEvaluateProfitOnlyPayout(input: BpPayoutEligibilityInput): {
  allowed: boolean;
  reason?: string;
  withdrawableProfit: number;
  normalizedUpi: string;
} {
  const kyc = String(input.kycStatus || "").trim().toLowerCase();
  const accStatus = String(input.accountStatus || "").trim().toLowerCase();
  const startBal = Number(input.startingBalance ?? 0);
  const curBal = Number(input.currentBalance ?? startBal);
  const reqAmt = Number(input.requestedAmount ?? 0);
  const normalizedUpi = String(input.upiId || "").trim().toLowerCase();

  const withdrawableProfit = Number.isFinite(startBal) && Number.isFinite(curBal)
    ? Math.max(0, Number((curBal - startBal).toFixed(2)))
    : 0;

  if (kyc !== "approved" && kyc !== "verified") {
    return { allowed: false, reason: "KYC must be approved before requesting a payout", withdrawableProfit, normalizedUpi };
  }
  if (accStatus === "breached" || accStatus === "suspended") {
    return { allowed: false, reason: "Breached or suspended accounts are not eligible for payout", withdrawableProfit, normalizedUpi };
  }
  if (!Number.isFinite(reqAmt) || reqAmt <= 0) {
    return { allowed: false, reason: "Enter a valid positive payout amount", withdrawableProfit, normalizedUpi };
  }
  if (reqAmt > withdrawableProfit) {
    return { allowed: false, reason: "Requested amount exceeds available profit above starting capital", withdrawableProfit, normalizedUpi };
  }
  const validUpi = /^[a-z0-9._-]{2,}@[a-z0-9._-]{2,}$/i.test(normalizedUpi);
  if (!validUpi) {
    return { allowed: false, reason: "Enter a valid UPI ID (e.g. trader@upi)", withdrawableProfit, normalizedUpi };
  }

  return { allowed: true, withdrawableProfit, normalizedUpi };
}

export function bpCanLockProfileAfterKyc(kycStatus?: string, otpVerified?: boolean): boolean {
  const st = String(kycStatus || "").trim().toLowerCase();
  return (st === "approved" || st === "verified") && otpVerified === true;
}


/* BP_CHART_ZOOM_PAN_MOBILE_POLISH_V1 */
export const BP_SUPPORTED_TIMEFRAMES = ["1m", "5m", "15m", "1h", "4h", "1D"] as const;
export type BpChartTimeframe = (typeof BP_SUPPORTED_TIMEFRAMES)[number];

export function bpNormalizeChartTimeframe(tf?: string): BpChartTimeframe {
  const raw = String(tf || "").trim();
  const match = BP_SUPPORTED_TIMEFRAMES.find((item) => item.toLowerCase() === raw.toLowerCase());
  return match || "15m";
}

export function bpClampChartViewport(params: {
  totalBars: number;
  visibleBars: number;
  offsetFromLatest: number;
  minBars?: number;
  maxBars?: number;
}): {
  visibleBars: number;
  offsetFromLatest: number;
} {
  const total = Math.max(0, Math.floor(Number(params.totalBars || 0)));
  const minB = Math.max(10, Math.floor(Number(params.minBars || 20)));
  const maxB = Math.max(minB, Math.floor(Number(params.maxBars || Math.max(minB, total || 200))));

  if (total === 0) {
    return { visibleBars: minB, offsetFromLatest: 0 };
  }

  const clampedVisible = Math.min(total, Math.max(Math.min(minB, total), Math.min(maxB, Math.floor(Number(params.visibleBars || 60)))));
  const maxOffset = Math.max(0, total - clampedVisible);
  const clampedOffset = Math.min(maxOffset, Math.max(0, Math.floor(Number(params.offsetFromLatest || 0))));

  return {
    visibleBars: clampedVisible,
    offsetFromLatest: clampedOffset
  };
}


/* BP_ADMIN_USER_SYNC_LOOKUP_V1 */
export interface BpPlayerSummary {
  id: string;
  userCode: string;
  email: string;
  name: string;
  kycStatus: string;
  walletBalance: number;
}

export function bpLookupPlayerRecord(
  query: string,
  users: Array<{
    id?: string | number;
    userId?: string | number;
    user_id?: string | number;
    userCode?: string;
    user_code?: string;
    email?: string;
    name?: string;
    full_name?: string;
    kycStatus?: string;
    kyc_status?: string;
    walletBalance?: number;
    wallet_balance?: number;
  }>
): BpPlayerSummary | null {
  const needle = String(query || "").trim().toLowerCase();
  if (!needle) return null;

  const list = Array.isArray(users) ? users : [];
  const found = list.find((u) => {
    const idStr = String(u.id ?? u.userId ?? u.user_id ?? "").trim().toLowerCase();
    const codeStr = String(u.userCode ?? u.user_code ?? "").trim().toLowerCase();
    const emailStr = String(u.email || "").trim().toLowerCase();
    return idStr === needle || codeStr === needle || emailStr === needle || (codeStr && codeStr.includes(needle));
  });

  if (!found) return null;

  return {
    id: String(found.id ?? found.userId ?? found.user_id ?? ""),
    userCode: String(found.userCode ?? found.user_code ?? ""),
    email: String(found.email || ""),
    name: String(found.name ?? found.full_name ?? "Trader"),
    kycStatus: String(found.kycStatus ?? found.kyc_status ?? "not_submitted"),
    walletBalance: Number(found.walletBalance ?? found.wallet_balance ?? 0)
  };
}

export function bpNormalizePublishedConfig(rawConfig: Record<string, unknown> | null | undefined) {
  const cfg = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  return {
    publishedAt: new Date().toISOString(),
    payment: cfg.payment && typeof cfg.payment === "object" ? cfg.payment : {},
    marketControls: cfg.market_controls && typeof cfg.market_controls === "object"
      ? cfg.market_controls
      : (cfg.marketControls && typeof cfg.marketControls === "object" ? cfg.marketControls : {}),
    coupons: Array.isArray(cfg.coupons) ? cfg.coupons : [],
    competitions: Array.isArray(cfg.competitions) ? cfg.competitions : [],
    challenges: Array.isArray(cfg.challenges) ? cfg.challenges : []
  };
}


/* BP_MAINTENANCE_NOTICE_BILINGUAL_V1 */
export interface BpMaintenanceNotice {
  active: boolean;
  serverAlive: true;
  titleEn: string;
  titleHi: string;
  messageEn: string;
  messageHi: string;
}

export function bpShouldBypassMaintenance(user?: {
  email?: string;
  role?: string;
  userCode?: string;
  user_code?: string;
} | null): boolean {
  if (!user) return false;
  const email = String(user.email || "").trim().toLowerCase();
  const role = String(user.role || "").trim().toLowerCase();
  return email === "dharmeshofficial65@gmail.com" || role === "admin" || role === "super_admin";
}

export function bpGetMaintenanceBanner(
  killSwitchActive: boolean,
  user?: {
    email?: string;
    role?: string;
    userCode?: string;
    user_code?: string;
  } | null
): BpMaintenanceNotice {
  if (!killSwitchActive || bpShouldBypassMaintenance(user)) {
    return {
      active: false,
      serverAlive: true,
      titleEn: "System Live",
      titleHi: "System Live Hai",
      messageEn: "All systems are operational.",
      messageHi: "Sabhi services normal chal rahi hain."
    };
  }

  return {
    active: true,
    serverAlive: true,
    titleEn: "Scheduled Maintenance in Progress ? Your ID & Funds Are Safe",
    titleHi: "Server Par Kaam Chalu Hai (In Maintenance) ? Aapki ID Safe Hai",
    messageEn:
      "The server is online and active, while our team is performing maintenance. Your ID, account balance, and records are completely safe.",
    messageHi:
      "Abhi server par kaam chalu hai isliye system maintenance mein hai. Aapki ID, balance aur data bilkul safe hai ? kaam hote hi normal access wapas aa jayega."
  };
}


/* BP_VISUAL_THEME_POLISH_V1 */
export function bpApplyVisualThemePolish(
  doc: Document | null | undefined = typeof document !== "undefined" ? document : null
): void {
  if (!doc || !doc.head) return;
  const styleId = "bp-visual-theme-polish-v1";
  if (doc.getElementById(styleId)) return;

  const style = doc.createElement("style");
  style.id = styleId;
  style.textContent = [
    "body { font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }",
    ".bp-g-card, .card, .panel, [class*=\"card\"] { backdrop-filter: blur(8px); transition: border-color 180ms ease, box-shadow 180ms ease, transform 180ms ease; }",
    "button:not(:disabled), [role=\"button\"]:not([aria-disabled=\"true\"]) { transition: transform 140ms ease, filter 160ms ease, box-shadow 160ms ease, border-color 160ms ease; }",
    "button:not(:disabled):hover, [role=\"button\"]:not([aria-disabled=\"true\"]):hover { filter: brightness(1.05); }",
    "button:not(:disabled):active, [role=\"button\"]:not([aria-disabled=\"true\"]):active { transform: scale(0.99); }",
    "input:focus, select:focus, textarea:focus { outline: 2px solid rgba(34, 211, 238, 0.45); outline-offset: 1px; }",
    "table th { letter-spacing: 0.03em; font-weight: 700; }"
  ].join("\n");

  doc.head.appendChild(style);
}


/* BP_KYC_AND_COMP_PUBLISH_SYNC_V1 */
export interface BpCompetitionItem {
  id?: string | number;
  title?: string;
  published?: boolean;
  status?: string;
  closedNewEntries?: boolean;
  joined_count?: number;
  max_participants?: number;
}

export function bpFilterActivePublishedCompetitions(items: BpCompetitionItem[] | null | undefined): BpCompetitionItem[] {
  const list = Array.isArray(items) ? items : [];
  return list.filter((item) => {
    if (!item || typeof item !== "object") return false;
    if (item.published === false) return false;
    const st = String(item.status || "published").trim().toLowerCase();
    return st !== "deleted" && st !== "archived" && st !== "draft";
  });
}

export function bpCanBuyOrJoinCompetition(item: BpCompetitionItem | null | undefined): {
  ok: boolean;
  reason?: string;
} {
  if (!item || typeof item !== "object") {
    return { ok: false, reason: "Competition not found" };
  }
  if (item.published === false || String(item.status || "").toLowerCase() === "draft") {
    return { ok: false, reason: "This competition is not published yet" };
  }
  const st = String(item.status || "active").trim().toLowerCase();
  if (st === "deleted" || st === "archived" || st === "ended" || item.closedNewEntries === true) {
    return { ok: false, reason: "New entries for this competition are closed" };
  }
  const maxP = Number(item.max_participants || 0);
  const joined = Number(item.joined_count || 0);
  if (maxP > 0 && joined >= maxP) {
    return { ok: false, reason: "Competition participant limit is full" };
  }
  return { ok: true };
}

export function bpNormalizeKycState(user: {
  kyc_verified?: boolean;
  kycVerified?: boolean;
  kyc_status?: string;
  kycStatus?: string;
} | null | undefined): {
  status: "not_submitted" | "pending" | "approved" | "rejected";
  verified: boolean;
  label: string;
} {
  const raw = String(user?.kyc_status ?? user?.kycStatus ?? "").trim().toLowerCase();
  const isFlagVerified = Boolean(user?.kyc_verified ?? user?.kycVerified);

  if (isFlagVerified || raw === "approved" || raw === "verified" || raw === "passed") {
    return { status: "approved", verified: true, label: "Verified / Approved" };
  }
  if (raw === "rejected" || raw === "declined") {
    return { status: "rejected", verified: false, label: "Rejected ? Update Details" };
  }
  if (raw === "pending" || raw === "submitted" || raw === "under_review") {
    return { status: "pending", verified: false, label: "Pending Review" };
  }
  return { status: "not_submitted", verified: false, label: "Not Submitted" };
}

window.addEventListener("mousemove", function (e) {
          const rect = chartCanvas.getBoundingClientRect();
          hoverMouseX = (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) ? (e.clientX - rect.left) : null;
          hoverMouseY = (hoverMouseX != null) ? (e.clientY - rect.top) : null;
          if (isDraggingChart) {
            const pxPerCandle = Math.max(4, rect.width / Math.max(12, visibleCandleCount));
            viewOffset = Math.max(0, dragStartOffset + Math.round((e.clientX - dragStartX) / pxPerCandle));
          }
          drawBtcChart();
        });
        window.addEventListener("mouseup", function () { isDraggingChart = false; });
        chartCanvas.addEventListener("wheel", function (e) {
          e.preventDefault();
          visibleCandleCount = e.deltaY < 0 ? Math.max(14, visibleCandleCount - 6) : Math.min(120, visibleCandleCount + 6);
          drawBtcChart();
        }, { passive: false });
      }

      function makeEmptyRow(colSpan, text) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = colSpan;
        td.className = "muted";
        td.textContent = text;
        tr.appendChild(td);
        return tr;
      }

      function makeCell(text, className) {
        const td = document.createElement("td");
        if (className) td.className = className;
        td.textContent = String(text);
        return td;
      }

      function makeActionButton(label, extraClass, attrs) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "act-btn" + (extraClass ? " " + extraClass : "");
        btn.style.padding = "6px 10px";
        btn.style.fontSize = "12px";
        btn.textContent = label;
        Object.keys(attrs).forEach(function (k) { btn.setAttribute(k, String(attrs[k])); });
        return btn;
      }

      function formatActiveRulesList(rulesObj) {
        if (!rulesObj) return [];
        const active = [];
        propRuleCatalog.forEach(function (meta) {
          const r = rulesObj[meta.key];
          if (r && r.enabled) {
            const txt = meta.unit === "flag"
              ? "Enforced"
              : (meta.hasDollar && Number(r.dollar || 0) > 0 ? (r.value + meta.unit + " / $" + r.dollar) : (r.value + (meta.unit === "$" ? "" : " ") + meta.unit));
            active.push({ key: meta.key, label: meta.label, text: txt });
          }
        });
        return active;
      }

      function renderTradesTable() {
        const posBody = document.getElementById("posRows");
        if (!posBody) return;
        posBody.textContent = "";
        const activeAcc = getActiveCompetitionAccount();
        const accCompId = activeAcc ? activeAcc.competitionId : "";
        const positions = accCompId
          ? (currentState.positions || []).filter(function (p) { return p.competitionId === accCompId; }).slice(0, 12)
          : [];
        if (!positions.length) {
          posBody.appendChild(makeEmptyRow(7, activeAcc ? "No trades yet — open BUY or SELL to see live P&L" : "Buy & activate a competition account with BP Coins to trade"));
          return;
        }
        positions.forEach(function (p) {
          const pPair = p.pair || "BTCUSDT";
          const curPx = Number(pairPrices[pPair] || 95000);
          const pnlVal = p.status === "open" ? computeLivePnl(p, curPx) : Number(p.pnl || 0);
          const tr = document.createElement("tr");
          tr.style.height = "38px";
          tr.appendChild(makeCell(pPair.replace("USDT", "/USD"), "num"));
          tr.appendChild(makeCell(String(p.side || "").toUpperCase()));
          tr.appendChild(makeCell(p.qty || 1, "num"));
          tr.appendChild(makeCell(formatPairPrice(pPair, p.entryPrice), "num"));
          tr.appendChild(makeCell(formatPairPrice(pPair, curPx), "num"));
          const pnlTd = makeCell((pnlVal >= 0 ? "+" : "") + "$" + pnlVal.toFixed(2), "num");
          pnlTd.style.color = pnlVal >= 0 ? "#10B981" : "#EF4444";
          tr.appendChild(pnlTd);
          const tdAct = document.createElement("td");
          if (p.status === "open") tdAct.appendChild(makeActionButton("Close", "", { "data-act": "close_trade", "data-id": p.id }));
          else tdAct.textContent = String(p.status || "closed");
          tr.appendChild(tdAct);
          posBody.appendChild(tr);
        });
      }

      function renderCompetitionsView() {
        const pubContainer = document.getElementById("publishedCompetitionsContainer");
        const joinedCard = document.getElementById("joinedCompetitionsSection");
        const joinedDetails = document.getElementById("joinedCompetitionDetails");
        const joinedRulesGrid = document.getElementById("joinedCompetitionRulesGrid");
        const joinedBadge = document.getElementById("joinedAccountStateBadge");
        const statusBadge = document.getElementById("compStatusBadge");

        const usr = getActiveUser();
        const joinedList = (usr && Array.isArray(usr.joinedCompetitions)) ? usr.joinedCompetitions : [];
        const activeAcc = getActiveCompetitionAccount();
        const comps = Array.isArray(currentState.competitions) ? currentState.competitions : [];
// BP_FRONTEND_COMPETITIONS_CACHE
        var compsList = comps;
        try {
          var compStorageKey = "bp_competitions_cache_v1";
          if (compsList.length > 0) {
            localStorage.setItem(compStorageKey, JSON.stringify(compsList));
          } else {
            var cachedComps = JSON.parse(localStorage.getItem(compStorageKey) || "[]");
            if (Array.isArray(cachedComps) && cachedComps.length > 0) {
              compsList = cachedComps;
            }
          }
        } catch (_e) {}
        const publishedComps = compsList.filter(function (c) { return Boolean(c && (c.published || c.isPublished)); });

        if (joinedCard && joinedDetails && joinedRulesGrid) {
          if (activeAcc) {
            const jComp = comps.find(function (c) { return c.id === activeAcc.competitionId; }) || activeAcc;
            joinedCard.style.display = "block";
            const accState = String(activeAcc.state || "active").toUpperCase();
            if (joinedBadge) {
              joinedBadge.textContent = accState + " ACCOUNT";
              joinedBadge.style.borderColor = accState === "BREACHED" ? "#EF4444" : "#10B981";
              joinedBadge.style.color = accState === "BREACHED" ? "#EF4444" : "#10B981";
            }
            const eq = Number(activeAcc.equity ?? activeAcc.startingCapital ?? 0);
            const cap = Number(activeAcc.startingCapital ?? 0);
            joinedDetails.textContent =
              "Competition: " + (jComp.name || activeAcc.competitionName || "Active Competition") +
              " • Capital: $" + cap.toLocaleString() +
              " • Equity: $" + eq.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) +
              " • Status: " + accState;

            joinedRulesGrid.textContent = "";
            formatActiveRulesList(jComp.rules || activeAcc.rules).forEach(function (ar) {
              const pill = document.createElement("div");
              pill.className = "info-box";
              pill.style.marginBottom = "0";
              pill.style.padding = "10px";
              const t = document.createElement("div");
              t.className = "muted";
              t.style.fontSize = "12px";
              t.textContent = ar.label;
              const v = document.createElement("div");
              v.className = "num";
              v.style.fontWeight = "800";
              v.style.marginTop = "4px";
              v.textContent = ar.text;
              pill.appendChild(t);
              pill.appendChild(v);
              joinedRulesGrid.appendChild(pill);
            });
          } else {
            joinedCard.style.display = "none";
          }
        }

        if (!pubContainer) return;
        pubContainer.textContent = "";
        if (!publishedComps.length) {
          if (statusBadge) statusBadge.textContent = "COMING SOON";
          const emptyBox = document.createElement("div");
          emptyBox.className = "info-box";
          emptyBox.style.marginBottom = "0";
          emptyBox.textContent = "No competitions published right now.";
          pubContainer.appendChild(emptyBox);
          return;
        }
        if (statusBadge) statusBadge.textContent = publishedComps.length + " LIVE";
        publishedComps.forEach(function (c) {
          const card = document.createElement("div");
          card.className = "info-box";
          const head = document.createElement("div");
          head.style.display = "flex";
          head.style.justifyContent = "space-between";
          head.style.alignItems = "center";
          head.style.flexWrap = "wrap";
          head.style.gap = "8px";
          head.style.marginBottom = "10px";
          const entryBp = Number(c.entryFeeBp ?? c.entryFeeBpc ?? 0);
          const title = document.createElement("div");
          title.style.fontWeight = "800";
          title.style.fontSize = "16px";
          title.textContent = c.name + " • Buy: " + entryBp + " BP ($" + entryBp + ") • Capital: $" + Number(c.startingCapital || 0).toLocaleString();
          const alreadyJoined = joinedList.some(function (jc) { return jc.competitionId === c.id; });
          const btn = makeActionButton(alreadyJoined ? "Joined Competition" : ("Buy Competition (" + entryBp + " BP)"), alreadyJoined ? "" : "primary", {
            "data-act": "join_published_comp",
            "data-id": c.id
          });
          if (alreadyJoined) btn.disabled = true;
          head.appendChild(title);
          head.appendChild(btn);
          card.appendChild(head);

          const rulesWrap = document.createElement("div");
          rulesWrap.style.display = "flex";
          rulesWrap.style.flexWrap = "wrap";
          rulesWrap.style.gap = "8px";
          formatActiveRulesList(c.rules).forEach(function (ar) {
            const b = document.createElement("span");
            b.className = "badge";
            b.textContent = ar.label + ": " + ar.text;
            rulesWrap.appendChild(b);
          });
          card.appendChild(rulesWrap);
          pubContainer.appendChild(card);
        });
      }

      function renderCompetitionLeaderboards() {
        const comps = Array.isArray(currentState.competitions) ? currentState.competitions : [];
        const lbs = currentState.competitionLeaderboards || {};
        const sel = document.getElementById("rankingCompSelect");
        if (sel) {
          const prevVal = selectedRankingCompId || sel.value;
          sel.textContent = "";
          if (!comps.length) {
            const opt = document.createElement("option");
            opt.value = "";
            opt.textContent = "No Competition Yet";
            sel.appendChild(opt);
          } else {
            comps.forEach(function (c) {
              const opt = document.createElement("option");
              opt.value = c.id;
              opt.textContent = c.name;
              sel.appendChild(opt);
            });
            const activeAcc = getActiveCompetitionAccount();
            selectedRankingCompId = (prevVal && comps.some(function (c) { return c.id === prevVal; }))
              ? prevVal
              : ((activeAcc && activeAcc.competitionId) || comps[0].id);
            sel.value = selectedRankingCompId;
          }
        }
        const rows = selectedRankingCompId && Array.isArray(lbs[selectedRankingCompId]) ? lbs[selectedRankingCompId] : [];
        const lbMain = document.getElementById("lbRows");
        const lbOv = document.getElementById("lbRowsOverview");
        if (lbMain) {
          lbMain.textContent = "";
          if (!rows.length) lbMain.appendChild(makeEmptyRow(6, "No players in this competition rank board yet"));
          else {
            rows.forEach(function (r) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell("#" + r.rank, "num"));
              tr.appendChild(makeCell(r.displayName || "Player"));
              tr.appendChild(makeCell(Number(r.pnlPct || 0).toFixed(2) + "%", "num"));
              tr.appendChild(makeCell(Number(r.maxDrawdownPctUsed || 0).toFixed(2) + "%", "num"));
              tr.appendChild(makeCell("$" + Number(r.equity || 0).toLocaleString(), "num"));
              tr.appendChild(makeCell(r.state || "active"));
              lbMain.appendChild(tr);
            });
          }
        }
        if (lbOv) {
          lbOv.textContent = "";
          if (!rows.length) lbOv.appendChild(makeEmptyRow(5, "Join a competition to see rank board"));
          else {
            rows.slice(0, 5).forEach(function (r) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell("#" + r.rank, "num"));
              tr.appendChild(makeCell(r.displayName || "Player"));
              tr.appendChild(makeCell(Number(r.pnlPct || 0).toFixed(2) + "%", "num"));
              tr.appendChild(makeCell(Number(r.maxDrawdownPctUsed || 0).toFixed(2) + "%", "num"));
              tr.appendChild(makeCell(r.state || "active"));
              lbOv.appendChild(tr);
            });
          }
        }
      }

      function renderAdminUsersTable(filterText) {
        const tbody = document.getElementById("adminUsersRows");
        if (!tbody) return;
        tbody.textContent = "";
        const q = String(filterText || "").trim().toLowerCase();
        const users = (currentState.users || []).filter(function (u) {
          if (!q) return true;
          return String(u.bpId || "").toLowerCase().includes(q) ||
            String(u.name || "").toLowerCase().includes(q) ||
            String(u.email || "").toLowerCase().includes(q);
        });
        if (!users.length) {
          tbody.appendChild(makeEmptyRow(7, "No matching BP user found"));
          return;
        }
        users.forEach(function (u) {
          const tr = document.createElement("tr");
          tr.appendChild(makeCell(u.bpId, "num"));
          tr.appendChild(makeCell(u.name || "-"));
          tr.appendChild(makeCell(u.email || "-"));
          tr.appendChild(makeCell((u.walletBpc || 0) + " BP", "num"));
          tr.appendChild(makeCell((u.activeCompetition && u.activeCompetition.competitionName) || "None"));
          tr.appendChild(makeCell(String(u.status || "active").toUpperCase()));
          const tdAct = document.createElement("td");
          tdAct.appendChild(makeActionButton("Inspect", "primary", { "data-act": "admin_inspect_bp", "data-bpid": u.bpId }));
          if (u.bpId !== "BP001") {
            tdAct.appendChild(document.createTextNode(" "));
            tdAct.appendChild(makeActionButton(u.status === "suspended" ? "Activate" : "Suspend", u.status === "suspended" ? "" : "danger", {
              "data-act": "admin_toggle_user_status",
              "data-bpid": u.bpId
            }));
          }
          tr.appendChild(tdAct);
          tbody.appendChild(tr);
        });
      }

      function render(s) {
        if (s) currentState = Object.assign({}, currentState, s);
// BP_PRESERVE_COMPETITIONS_ON_RENDER
        try {
          var prevComps = Array.isArray(currentState.competitions) ? currentState.competitions : [];
          if (!Array.isArray(currentState.competitions) || currentState.competitions.length === 0) {
            var cached = JSON.parse(localStorage.getItem("bp_competitions_cache_v1") || "[]");
            if (Array.isArray(cached) && cached.length > 0) {
              currentState.competitions = cached;
            } else if (prevComps.length > 0) {
              currentState.competitions = prevComps;
            }
          }
          if (!currentState.competition && Array.isArray(currentState.competitions) && currentState.competitions.length > 0) {
            currentState.competition = currentState.competitions.find(function (c) { return Boolean(c && (c.published || c.isPublished)); }) || currentState.competitions[0] || null;
          }
        } catch (_e) {}
        syncEntryAuthModal();
        recalculateAllTrades();
        renderMarketStrips();

        const usr = getActiveUser();
        const activeAcc = getActiveCompetitionAccount();
        const bpCoins = usr ? Number(usr.walletBpc || 0) : 0;
        const eqVal = activeAcc ? Number(activeAcc.equity ?? activeAcc.startingCapital ?? 0) : 0;

        if (document.getElementById("ovWallet")) document.getElementById("ovWallet").textContent = bpCoins + " BP ($" + bpCoins + ")";
        if (document.getElementById("kpiWallet")) document.getElementById("kpiWallet").textContent = bpCoins + " BP";
        if (document.getElementById("balBadge")) document.getElementById("balBadge").textContent = bpCoins + " BP ($" + bpCoins + ")";
        if (document.getElementById("ovEquity")) document.getElementById("ovEquity").textContent = "$" + eqVal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        if (document.getElementById("kpiEquity")) document.getElementById("kpiEquity").textContent = "$" + eqVal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        if (document.getElementById("ovStatus")) {
          document.getElementById("ovStatus").textContent = activeAcc
            ? (activeAcc.competitionName + " (" + String(activeAcc.state || "active").toUpperCase() + ")")
            : "None Active (0 BP)";
        }
        if (document.getElementById("sideUserBpBadge")) document.getElementById("sideUserBpBadge").textContent = "ID: " + (currentUserBpId || "Guest");
        if (document.getElementById("settingsBpId")) document.getElementById("settingsBpId").textContent = currentUserBpId || "-";
        if (document.getElementById("settingsEmail")) document.getElementById("settingsEmail").textContent = currentUserEmail || "-";

        const isLocked = Boolean(usr && usr.emailLocked);
        const emailInp = document.getElementById("authTarget");
        if (emailInp) {
          emailInp.value = currentUserEmail;
          emailInp.readOnly = isLocked;
          emailInp.disabled = isLocked;
        }
        if (document.getElementById("emailLockBadge")) document.getElementById("emailLockBadge").textContent = isLocked ? "EMAIL LOCKED" : "EMAIL UNLOCKED";
        if (document.getElementById("kycSummaryBp")) document.getElementById("kycSummaryBp").textContent = currentUserBpId || "-";
        if (document.getElementById("kycSummaryEmail")) document.getElementById("kycSummaryEmail").textContent = currentUserEmail || "-";
        if (document.getElementById("kycSummaryLock")) document.getElementById("kycSummaryLock").textContent = isLocked ? "Permanently Locked" : "Editable until verified";

        const kycObj = (usr && usr.kyc) || null;
        const kycSt = String((kycObj && kycObj.status) || "not_submitted").toUpperCase();
        if (document.getElementById("kycStatusBadge")) document.getElementById("kycStatusBadge").textContent = kycSt;
        if (document.getElementById("kycSummaryStatus")) document.getElementById("kycSummaryStatus").textContent = kycSt;
        if (document.getElementById("kycSummaryDetails")) {
          if (kycObj && kycObj.fullName) {
            document.getElementById("kycSummaryDetails").textContent =
              kycObj.fullName + " • DOB: " + (kycObj.dob || "-") + " • " + (kycObj.city || "") + ", " + (kycObj.stateName || "") +
              " • PAN: " + (kycObj.panNumber || "-") + " • " + (kycObj.idType || "ID") + ": " + (kycObj.idNumber || "-");
          } else {
            document.getElementById("kycSummaryDetails").textContent = "No KYC record submitted yet.";
          }
        }

        const unreadCount = (currentState.notifications || []).filter(function (n) { return !n.read; }).length;
        if (document.getElementById("notifBadge")) document.getElementById("notifBadge").textContent = unreadCount + " Unread";

        const dashBox = document.getElementById("dashAccountBox");
        if (dashBox) {
          const openCount = activeAcc
            ? (currentState.positions || []).filter(function (p) { return p.competitionId === activeAcc.competitionId && p.status === "open"; }).length
            : 0;
          dashBox.textContent =
            "ID: " + (currentUserBpId || "-") + " • Email: " + (currentUserEmail || "-") +
            " • BP Coins: " + bpCoins + " BP ($" + bpCoins + ") • Equity: $" + eqVal.toFixed(2) + " • Open Trades: " + openCount;
        }

        renderCompetitionsView();
        renderCompetitionLeaderboards();
        renderTradesTable();

        const ledgerBody = document.getElementById("ledgerRows");
        if (ledgerBody) {
          ledgerBody.textContent = "";
          const ledger = (usr && Array.isArray(usr.ledger)) ? usr.ledger : [];
          if (!ledger.length) {
            ledgerBody.appendChild(makeEmptyRow(5, "No BP Coin transactions yet"));
          } else {
            ledger.forEach(function (e) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(e.type));
              tr.appendChild(makeCell(e.direction));
              tr.appendChild(makeCell(e.amount + " BP", "num"));
              tr.appendChild(makeCell(e.balanceAfter + " BP", "num"));
              tr.appendChild(makeCell(e.note || "", "muted"));
              ledgerBody.appendChild(tr);
            });
          }
        }

        const payoutBody = document.getElementById("payoutRows");
        if (payoutBody) {
          payoutBody.textContent = "";
          const pays = (currentState.payoutRequests || []).filter(function (pr) {
            return (!pr.bpId || pr.bpId === currentUserBpId) || (pr.email === currentUserEmail);
          });
          if (!pays.length) {
            payoutBody.appendChild(makeEmptyRow(4, "No BP payout requests yet"));
          } else {
            pays.forEach(function (pr) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(pr.id, "num"));
              tr.appendChild(makeCell((pr.amountBp ?? pr.amount) + " BP", "num"));
              tr.appendChild(makeCell(pr.destination));
              tr.appendChild(makeCell(String(pr.status || "pending").toUpperCase()));
              payoutBody.appendChild(tr);
            });
          }
        }

        const tktBody = document.getElementById("ticketRows");
        if (tktBody) {
          tktBody.textContent = "";
          const tickets = currentState.tickets || [];
          if (!tickets.length) tktBody.appendChild(makeEmptyRow(4, "No support tickets yet"));
          else {
            tickets.forEach(function (t) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(t.id, "num"));
              tr.appendChild(makeCell(t.subject));
              tr.appendChild(makeCell(t.status));
              tr.appendChild(makeCell(t.adminNote || "", "muted"));
              tktBody.appendChild(tr);
            });
          }
        }

        const notifBody = document.getElementById("notifRows");
        if (notifBody) {
          notifBody.textContent = "";
          const notifs = currentState.notifications || [];
          if (!notifs.length) notifBody.appendChild(makeEmptyRow(3, "No alerts"));
          else {
            notifs.forEach(function (n) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(n.title));
              tr.appendChild(makeCell(n.body, "muted"));
              const tdState = document.createElement("td");
              if (n.read) tdState.textContent = "Read";
              else tdState.appendChild(makeActionButton("Mark Read", "", { "data-act": "mark_notif_read", "data-id": n.id }));
              tr.appendChild(tdState);
              notifBody.appendChild(tr);
            });
          }
        }

        // Admin views
        const usersList = Array.isArray(currentState.users) ? currentState.users : [];
        const cutoff24h = Date.now() - (24 * 60 * 60 * 1000);
        const newUsersCount = usersList.filter(function (u) {
          const ts = Date.parse(u.createdAt || u.created_at || "");
          return Number.isFinite(ts) ? ts >= cutoff24h : true;
        }).length;
        const activeUsersCount = usersList.filter(function (u) {
          return String(u.status || "active").toLowerCase() === "active";
        }).length;
        if (document.getElementById("admTotalReg")) document.getElementById("admTotalReg").textContent = String(usersList.length);
        if (document.getElementById("admTotalUsers")) document.getElementById("admTotalUsers").textContent = String(usersList.length);
        if (document.getElementById("admNewUsers")) document.getElementById("admNewUsers").textContent = String(newUsersCount);
        if (document.getElementById("admActiveUsers")) document.getElementById("admActiveUsers").textContent = String(activeUsersCount);
        renderAdminUsersTable((document.getElementById("adminBpSearchInput") || {}).value || "");

        const cpnBody = document.getElementById("adminCouponRows");
        if (cpnBody) {
          cpnBody.textContent = "";
          const cpns = currentState.coupons || [];
          if (!cpns.length) cpnBody.appendChild(makeEmptyRow(7, "No coupons created yet"));
          else {
            cpns.forEach(function (c) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(c.code, "num"));
              var cType = String(c.discountType || "");
              var cLabel = cType === "OFF_FLAT" ? ("Rs. " + c.value + " OFF")
                : cType === "OFF_PERCENT" ? (c.value + "% OFF")
                : cType === "BONUS_PERCENT" ? ("+" + c.value + "% Bonus")
                : (c.value === "flat" ? ("+" + c.value + " BP Bonus") : ("+" + c.value + " Rs. Bonus"));
              tr.appendChild(makeCell(cLabel, "num"));
              tr.appendChild(makeCell((c.minTopupBp || 0) + " BP", "num"));
              tr.appendChild(makeCell((c.usedCount || 0) + " / " + c.maxUses, "num"));
              tr.appendChild(makeCell(c.expiresAt ? new Date(c.expiresAt).toLocaleString() : "No Expiry"));
              tr.appendChild(makeCell(c.active ? "ACTIVE" : "DISABLED"));
              const tdAct = document.createElement("td");
              tdAct.appendChild(makeActionButton(c.active ? "Disable" : "Enable", "", { "data-act": "admin_toggle_coupon", "data-code": c.code }));
              tdAct.appendChild(document.createTextNode(" "));
              tdAct.appendChild(makeActionButton("Delete", "danger", { "data-act": "admin_delete_coupon", "data-code": c.code }));
              tr.appendChild(tdAct);
              cpnBody.appendChild(tr);
            });
          }
        }

        const admKycBody = document.getElementById("adminKycRows");
        if (admKycBody) {
          admKycBody.textContent = "";
          const kList = usersList.filter(function (u) { return u.kyc && u.kyc.fullName; });
          if (!kList.length) admKycBody.appendChild(makeEmptyRow(5, "No KYC submissions yet"));
          else {
            kList.forEach(function (u) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(u.bpId, "num"));
              tr.appendChild(makeCell(u.kyc.fullName));
              tr.appendChild(makeCell((u.kyc.panNumber || "-") + " / " + (u.kyc.idType || "-"), "num"));
              tr.appendChild(makeCell(String(u.kyc.status || "pending_review").toUpperCase()));
              const tdA = document.createElement("td");
              tdA.appendChild(makeActionButton("Verify", "primary", { "data-act": "admin_decide_kyc", "data-bpid": u.bpId, "data-dec": "verified" }));
              tdA.appendChild(document.createTextNode(" "));
              tdA.appendChild(makeActionButton("Reject", "danger", { "data-act": "admin_decide_kyc", "data-bpid": u.bpId, "data-dec": "rejected" }));
              tr.appendChild(tdA);
              admKycBody.appendChild(tr);
            });
          }
        }

        const admCompBody = document.getElementById("adminCompRows");
        if (admCompBody) {
          admCompBody.textContent = "";
          const comps = currentState.competitions || [];
          if (!comps.length) admCompBody.appendChild(makeEmptyRow(6, "No competitions configured yet"));
          else {
            comps.forEach(function (c) {
              const activeCount = formatActiveRulesList(c.rules).length;
              const entryBp = Number(c.entryFeeBp ?? c.entryFeeBpc ?? 0);
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(c.name));
              tr.appendChild(makeCell(entryBp + " BP", "num"));
              tr.appendChild(makeCell("$" + Number(c.startingCapital || 0).toLocaleString(), "num"));
              tr.appendChild(makeCell(activeCount + " rules", "num"));
              tr.appendChild(makeCell(c.published ? "LIVE" : "HIDDEN"));
              const tdAct = document.createElement("td");
              tdAct.appendChild(makeActionButton(c.published ? "Hide" : "Publish", "primary", {
                "data-act": "admin_toggle_comp",
                "data-id": c.id,
                "data-pub": c.published ? "false" : "true"
              }));
              tdAct.appendChild(document.createTextNode(" "));
              tdAct.appendChild(makeActionButton("Delete", "danger", { "data-act": "admin_delete_comp", "data-id": c.id }));
              tr.appendChild(tdAct);
              admCompBody.appendChild(tr);
            });
          }
        }

        const topupBody = document.getElementById("adminTopupRows");
        if (topupBody) {
          topupBody.textContent = "";
          const topups = currentState.topupRequests || [];
          if (!topups.length) topupBody.appendChild(makeEmptyRow(7, "No BP topup requests"));
          else {
            topups.forEach(function (t) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(t.id, "num"));
              tr.appendChild(makeCell(t.bpId || "-", "num"));
              tr.appendChild(makeCell(t.utr, "num"));
              tr.appendChild(makeCell((t.claimedBp ?? t.claimedAmount) + " BP", "num"));
              tr.appendChild(makeCell(t.couponCode || "-"));
              tr.appendChild(makeCell(String(t.status || "pending").toUpperCase()));
              const tdAct = document.createElement("td");
              if (t.status === "pending") {
                tdAct.appendChild(makeActionButton("Approve", "primary", { "data-act": "approve_topup", "data-id": t.id }));
                tdAct.appendChild(document.createTextNode(" "));
                tdAct.appendChild(makeActionButton("Reject", "danger", { "data-act": "reject_topup", "data-id": t.id }));
              } else tdAct.textContent = "-";
              tr.appendChild(tdAct);
              topupBody.appendChild(tr);
            });
          }
        }

        const admPayBody = document.getElementById("adminPayoutRows");
        if (admPayBody) {
          admPayBody.textContent = "";
          const pays = currentState.payoutRequests || [];
          if (!pays.length) admPayBody.appendChild(makeEmptyRow(6, "No BP payout requests"));
          else {
            pays.forEach(function (p) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(p.id, "num"));
              tr.appendChild(makeCell(p.bpId || "-", "num"));
              tr.appendChild(makeCell((p.amountBp ?? p.amount) + " BP", "num"));
              tr.appendChild(makeCell(p.destination));
              tr.appendChild(makeCell(String(p.status || "pending").toUpperCase()));
              const tdAct = document.createElement("td");
              if (p.status === "pending") {
                tdAct.appendChild(makeActionButton("Approve", "primary", { "data-act": "approve_payout", "data-id": p.id }));
                tdAct.appendChild(document.createTextNode(" "));
                tdAct.appendChild(makeActionButton("Reject", "danger", { "data-act": "reject_payout", "data-id": p.id }));
              } else tdAct.textContent = "-";
              tr.appendChild(tdAct);
              admPayBody.appendChild(tr);
            });
          }
        }

        const auditBody = document.getElementById("auditRows");
        if (auditBody) {
          auditBody.textContent = "";
          const audits = currentState.audits || [];
          if (!audits.length) auditBody.appendChild(makeEmptyRow(2, "No audit logs"));
          else {
            audits.forEach(function (a) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(a.action));
              tr.appendChild(makeCell(a.reason, "muted"));
              auditBody.appendChild(tr);
            });
          }
        }

        const adminTktBody = document.getElementById("adminTicketRows");
        if (adminTktBody) {
          adminTktBody.textContent = "";
          const tickets = currentState.tickets || [];
          if (!tickets.length) adminTktBody.appendChild(makeEmptyRow(4, "No support tickets"));
          else {
            tickets.forEach(function (t) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(t.id, "num"));
              tr.appendChild(makeCell(t.subject));
              tr.appendChild(makeCell(t.status));
              const tdAct = document.createElement("td");
              if (t.status !== "resolved") tdAct.appendChild(makeActionButton("Resolve", "primary", { "data-act": "resolve_ticket", "data-id": t.id }));
              else tdAct.textContent = "-";
              tr.appendChild(tdAct);
              adminTktBody.appendChild(tr);
            });
          }
        }
      }

      async function callPlatformApi(payload) {
        const res = await fetch("/api/platform/action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error((data && data.error) || "Request failed");
        return data;
      }

      async function requestOtp() {
        const target = (document.getElementById("authTarget") || {}).value.trim();
        const nameVal = (document.getElementById("authName") || {}).value.trim();
        const passVal = (document.getElementById("authPass") || {}).value || "";
        if (!target || !target.includes("@")) { showToast("Enter a valid email address", true); return; }
        try {
          const res = await fetch("/api/auth", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "request_otp", step: "request_otp", channel: "email", target, identifier: target, name: nameVal, password: passVal })
          });
          const data = await res.json();
          if (res.ok && data && data.ok) {
            authChallengeId = data.challengeId || "";
            const st = document.getElementById("authStatus");
            if (st) {
              st.textContent = data.fallbackMode
                ? ("SMTP Notice: " + (data.smtpError || "Mail fallback") + " • Backup OTP: " + (data.devOtp || ""))
                : ("OTP sent to " + target + ". Check your email inbox/spam.");
            }
            showToast(data.fallbackMode ? ("OTP ready: " + (data.devOtp || "")) : "OTP sent to email", false);
          } else {
            showToast((data && data.error) || "Could not send OTP", true);
          }
        } catch (e) { showToast("Could not send OTP", true); }
      }

      async function verifyOtp() {
        const code = (document.getElementById("authOtp") || {}).value.trim();
        if (!code) { showToast("Enter the 6-digit OTP", true); return; }
        try {
          const res = await fetch("/api/auth", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "verify_otp", step: "verify_otp", challengeId: authChallengeId, code, otp: code })
          });
          const data = await res.json();
          if (res.ok && data && data.ok && data.user) {
            isSignedIn = true;
            currentUserEmail = data.user.email;
            currentUserBpId = data.user.bpId;
            localStorage.setItem("bp_signed_in", "1");
            localStorage.setItem("bp_user_email", currentUserEmail);
            localStorage.setItem("bp_user_id", currentUserBpId);
            if (Array.isArray(data.users)) currentState.users = data.users;
            render(currentState);
            if (typeof syncEntryAuthModal === "function") syncEntryAuthModal();
            showToast("Verified & Email Locked • " + currentUserBpId, false);
          } else {
            showToast((data && data.error) || "Invalid OTP", true);
          }
        } catch (e) { showToast("Invalid OTP", true); }
      }

      const toggleBtn = document.getElementById("sidebarToggleBtn");
      const backdropEl = document.getElementById("sidebarBackdrop");
      if (toggleBtn) toggleBtn.addEventListener("click", toggleSidebar);
      if (backdropEl) backdropEl.addEventListener("click", closeSidebar);

      const rankSel = document.getElementById("rankingCompSelect");
      if (rankSel) {
        rankSel.addEventListener("change", function () {
          selectedRankingCompId = rankSel.value || "";
          renderCompetitionLeaderboards();
        });
      }

      
      let otpCooldownTimer = null;
      let otpCooldownLeft = 0;
      function startOtpCooldownBtn(btnEl, seconds) {
        otpCooldownLeft = Math.max(1, Number(seconds || 60));
        if (otpCooldownTimer) {
          clearInterval(otpCooldownTimer);
          otpCooldownTimer = null;
        }
        const buttons = Array.from(document.querySelectorAll('[data-act="send_signup_otp"], [data-act="send_reset_otp"]'));
        buttons.forEach(function (b) {
          if (!b.getAttribute("data-orig-label")) {
            b.setAttribute("data-orig-label", (b.textContent || "").trim() || "Send OTP");
          }
          b.disabled = true;
          b.style.opacity = "0.65";
          b.style.cursor = "not-allowed";
          b.textContent = "Resend in " + otpCooldownLeft + "s";
        });
        otpCooldownTimer = setInterval(function () {
          otpCooldownLeft -= 1;
          if (otpCooldownLeft <= 0) {
            clearInterval(otpCooldownTimer);
            otpCooldownTimer = null;
            buttons.forEach(function (b) {
              b.disabled = false;
              b.style.opacity = "";
              b.style.cursor = "";
              b.textContent = b.getAttribute("data-orig-label") || "Send OTP";
            });
            return;
          }
          buttons.forEach(function (b) {
            b.textContent = "Resend in " + otpCooldownLeft + "s";
          });
        }, 1000);
      }

      document.addEventListener("click", async function (ev) {
        const target = ev.target;
        if (!target || !target.closest) return;

        const switchPairEl = target.closest("[data-switch-pair]");
        if (switchPairEl) {
          selectedPair = switchPairEl.getAttribute("data-switch-pair") || "BTCUSDT";
          const ps = document.getElementById("pairSelect");
          if (ps) ps.value = selectedPair;
          viewOffset = 0;
          selectMenuItem("trade");
          fetchLiveCandles();
          connectKlineStream();
          return;
        }

        const navEl = target.closest("[data-nav]");
        if (navEl) {
          selectMenuItem(navEl.getAttribute("data-nav") || "overview");
          return;
        }

        const actEl = target.closest("[data-act]");
        if (!actEl) return;
        const act = actEl.getAttribute("data-act");

        if (act === "switch_auth_box") {
          const box = actEl.getAttribute("data-box") || "signin";
          if (document.getElementById("authBoxSignin")) document.getElementById("authBoxSignin").style.display = box === "signin" ? "flex" : "none";
          if (document.getElementById("authBoxSignup")) document.getElementById("authBoxSignup").style.display = box === "signup" ? "flex" : "none";
          if (document.getElementById("authBoxForgot")) document.getElementById("authBoxForgot").style.display = box === "forgot" ? "flex" : "none";
          if (document.getElementById("authTabSignin")) document.getElementById("authTabSignin").className = "act-btn" + (box === "signin" ? " primary" : "");
          if (document.getElementById("authTabSignup")) document.getElementById("authTabSignup").className = "act-btn" + (box === "signup" ? " primary" : "");
          if (document.getElementById("authTabForgot")) document.getElementById("authTabForgot").className = "act-btn" + (box === "forgot" ? " primary" : "");
        } else if (act === "do_signin") {
          const identifier = ((document.getElementById("signinIdInput") || {}).value || "").trim();
          const password = ((document.getElementById("signinPassInput") || {}).value || "");
          const stEl = document.getElementById("entryAuthStatus");
          if (!identifier || !password) {
            const m = "Please enter Email ID or BP ID and Password.";
            if (stEl) stEl.textContent = m;
            showToast(m, true);
            return;
          }
          if (stEl) stEl.textContent = "Signing in...";
          try {
            const res = await fetch("/api/auth", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ step: "login_account", identifier, password })
            });
            const txt = await res.text();
            let data = null;
            try { data = JSON.parse(txt); } catch (e) { data = { ok: false, error: txt || ("HTTP " + res.status) }; }
            if (!res.ok || !data || !data.ok || !data.user) {
              let msg = (data && data.error) || ("Sign in failed (" + res.status + ")");
            if (typeof msg === "string" && (msg.includes("<svg") || msg.includes("<html") || msg.includes("<!DOCTYPE") || res.status === 502 || res.status === 503)) {
              msg = "Server temporarily busy/restarting (" + res.status + "). Wait 5s and click Sign In again.";
            }
              if (stEl) stEl.textContent = msg;
              showToast(msg, true);
              return;
            }
            isSignedIn = true;
            currentUserEmail = data.user.email || identifier;
            currentUserBpId = data.user.bpId || "BP001";
            localStorage.setItem("bp_signed_in", "1");
            localStorage.setItem("bp_user_email", currentUserEmail);
            localStorage.setItem("bp_user_id", currentUserBpId);
            if (Array.isArray(data.users)) currentState.users = data.users;
            if (stEl) stEl.textContent = "Signed in as " + currentUserBpId;
            render(currentState);
            if (typeof syncEntryAuthModal === "function") syncEntryAuthModal();
            showToast("Signed in • ID: " + currentUserBpId, false);
          } catch (err) {
            let errMsg = "Sign in error: " + (err && err.message ? err.message : "Network error");
            if (errMsg.includes("<svg") || errMsg.includes("<html") || errMsg.includes("<!DOCTYPE")) {
              errMsg = "Server temporarily restarting. Wait 5s and try again.";
            }
            if (stEl) stEl.textContent = errMsg;
            showToast(errMsg, true);
          }
        } else if (act === "send_signup_otp") {
          const name = ((document.getElementById("signupNameInput") || {}).value || "").trim();
          const email = ((document.getElementById("signupEmailInput") || {}).value || "").trim();
          const password = ((document.getElementById("signupPassInput") || {}).value || "");
          const stEl = document.getElementById("entryAuthStatus");
          if (stEl) stEl.textContent = "Sending signup OTP...";
          try {
            const res = await fetch("/api/auth", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ step: "send_signup_otp", name, email, password })
            });
            const txt = await res.text();
            let data = null;
            try { data = JSON.parse(txt); } catch (_) { data = { ok: false, error: txt || ("HTTP " + res.status) }; }
            console.log("[send_signup_otp]", res.status, data);
            if (!res.ok || !data || !data.ok) {
              const msg = (data && (data.error || data.detail)) || ("Could not send signup OTP (" + res.status + ")");
              if (stEl) stEl.textContent = msg;
              showToast(msg, true);
              return;
            }
            authChallengeId = data.challengeId || "";
            const sentTo = data.email || email;
            const msg = "OTP sent to " + sentTo + "! Check your inbox/spam (1 OTP allowed per 60s).";
            if (stEl) stEl.textContent = msg;
            showToast(msg, false);
            if (typeof startOtpCooldownBtn === "function") startOtpCooldownBtn(actEl, 60);
          } catch (err) {
            console.error("[send_signup_otp error]", err);
            const msg = "Could not send signup OTP: " + (err && err.message ? err.message : "Network error");
            if (stEl) stEl.textContent = msg;
            showToast(msg, true);
          }
        } else if (act === "do_signup") {
          const name = (document.getElementById("signupNameInput") || {}).value.trim();
          const password = (document.getElementById("signupPassInput") || {}).value || "";
          const otp = (document.getElementById("signupOtpInput") || {}).value.trim();
          const stEl = document.getElementById("entryAuthStatus");
          try {
            const res = await fetch("/api/auth", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ step: "complete_signup", challengeId: authChallengeId, name, password, otp })
            });
            const data = await res.json();
            if (!res.ok || !data.ok || !data.user) {
              const msg = (data && data.error) || "Signup OTP verification failed";
              if (stEl) stEl.textContent = msg;
              showToast(msg, true);
              return;
            }
            isSignedIn = true;
            currentUserEmail = data.user.email;
            currentUserBpId = data.user.bpId;
            localStorage.setItem("bp_signed_in", "1");
            localStorage.setItem("bp_user_email", currentUserEmail);
            localStorage.setItem("bp_user_id", currentUserBpId);
            if (Array.isArray(data.users)) currentState.users = data.users;
            render(currentState);
            if (typeof syncEntryAuthModal === "function") syncEntryAuthModal();
            showToast("Account created • Assigned ID: " + currentUserBpId, false);
          } catch (err) {
            showToast("Signup error", true);
          }
        } else if (act === "send_reset_otp") {
          const identifier = (document.getElementById("forgotIdInput") || {}).value.trim();
          const stEl = document.getElementById("entryAuthStatus");
          try {
            const res = await fetch("/api/auth", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ step: "send_reset_otp", identifier })
            });
            const txt = await res.text(); let data = null; try { data = JSON.parse(txt); } catch (_) { data = { ok: false, error: txt || ("HTTP " + res.status) }; } console.log("[send_reset_otp]", res.status, data);
            if (!res.ok || !data.ok) {
              const msg = (data && data.error) || "Could not send reset OTP";
              if (stEl) stEl.textContent = msg;
              showToast(msg, true);
              return;
            }
            authChallengeId = data.challengeId || "";
            if (typeof startOtpCooldownBtn === "function") startOtpCooldownBtn(actEl, 60);
            const msg = data.fallbackMode
              ? ("Reset Backup OTP: " + (data.devOtp || "") + " (" + (data.email || "") + ")")
              : ("Reset OTP sent to " + (data.email || identifier));
            if (stEl) stEl.textContent = msg;
            showToast(msg, false);
          } catch (err) { console.error("[send_reset_otp error]", err); const m = "Could not send reset OTP"; if (stEl) stEl.textContent = m; showToast(m, true); }
        } else if (act === "do_reset_pass") {
          const otp = (document.getElementById("forgotOtpInput") || {}).value.trim();
          const newPassword = (document.getElementById("forgotNewPassInput") || {}).value || "";
          const stEl = document.getElementById("entryAuthStatus");
          try {
            const res = await fetch("/api/auth", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ step: "reset_password_otp", challengeId: authChallengeId, otp, newPassword })
            });
            const txt = await res.text(); let data = null; try { data = JSON.parse(txt); } catch (_) { data = { ok: false, error: txt || ("HTTP " + res.status) }; } console.log("[do_reset_pass]", res.status, data);
            if (!res.ok || !data.ok) {
              const msg = (data && data.error) || "Password reset failed";
              if (stEl) stEl.textContent = msg;
              showToast(msg, true);
              return;
            }
            if (stEl) stEl.textContent = data.message || "Password reset successful!";
            showToast("Password reset! Now Sign In.", false);
            if (document.getElementById("authTabSignin")) document.getElementById("authTabSignin").click();
          } catch (err) { console.error("[do_reset_pass error]", err); const m = "Password reset error"; if (stEl) stEl.textContent = m; showToast(m, true); }
        } else if (act === "user_sign_out") {
          isSignedIn = false;
          localStorage.removeItem("bp_signed_in");
          sessionStorage.removeItem("bp_admin_token");
          syncEntryAuthModal();
          showToast("Signed out", false);
        } else if (act === "chart_zoom_in") {
          visibleCandleCount = Math.max(14, visibleCandleCount - 8);
          drawBtcChart();
        } else if (act === "chart_zoom_out") {
          visibleCandleCount = Math.min(120, visibleCandleCount + 8);
          drawBtcChart();
        } else if (act === "chart_pan_left") {
          viewOffset += 8;
          drawBtcChart();
        } else if (act === "chart_pan_right") {
          viewOffset = Math.max(0, viewOffset - 8);
          drawBtcChart();
        } else if (act === "chart_reset_live") {
          viewOffset = 0;
          visibleCandleCount = 48;
          drawBtcChart();
        } else if (act === "open_trade") {
          const activeAcc = getActiveCompetitionAccount();
          if (!activeAcc || activeAcc.state !== "active") {
            showToast("Active competition account required to trade!", true);
            return;
          }
          const px = Number(pairPrices[selectedPair] || 95000);
          currentState.positions.unshift({
            id: "TRD-" + String(Date.now()).slice(-5),
            competitionId: activeAcc.competitionId,
            pair: selectedPair,
            side: actEl.getAttribute("data-side") || "buy",
            leverage: Number((document.getElementById("levSelect") || {}).value || 10),
            qty: Math.max(0.01, Number((document.getElementById("qtyInput") || {}).value || 1)),
            sl: Number((document.getElementById("slInput") || {}).value || 0),
            tp: Number((document.getElementById("tpInput") || {}).value || 0),
            entryPrice: px,
            pnl: 0,
            status: "open"
          });
          render(currentState);
          showToast(actEl.getAttribute("data-side").toUpperCase() + " " + selectedPair + " @ " + formatPairPrice(selectedPair, px), false);
        } else if (act === "close_trade") {
          const trd = (currentState.positions || []).find(function (p) { return p.id === actEl.getAttribute("data-id") && p.status === "open"; });
          if (trd) {
            trd.pnl = computeLivePnl(trd, Number(pairPrices[trd.pair || selectedPair] || 95000));
            trd.status = "closed";
            const activeAcc = getActiveCompetitionAccount();
            if (activeAcc && activeAcc.competitionId === trd.competitionId) {
              const startCap = Number(activeAcc.startingCapital || activeAcc.balance || 5000);
              const nextBal = Number(activeAcc.balance ?? startCap) + trd.pnl;
              activeAcc.balance = Math.max(0, Number(nextBal.toFixed(2)));
            }
            render(currentState);
          }
        } else if (act === "clear_trade_history") {
          const activeAcc = getActiveCompetitionAccount();
          const accId = activeAcc ? activeAcc.competitionId : "";
          currentState.positions = (currentState.positions || []).filter(function (p) { return p.competitionId !== accId; });
          render(currentState);
          showToast("Trade history cleared", false);
        } else if (act === "submit_topup") {
          let out = null;
          try {
            out = await callPlatformApi({
              action: "validate_apply_topup",
              email: currentUserEmail,
              amount: Number((document.getElementById("topAmt") || {}).value || 0),
              utr: (document.getElementById("topUtr") || {}).value || "",
              couponCode: (document.getElementById("topCpn") || {}).value || ""
            });
            currentState.topupRequests = out.topupRequests || [];
            currentState.coupons = (out && (typeof out !== "undefined" && out && out.coupons)) || [];
            render(currentState);
            showToast("BP topup request sent for Admin approval", false);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "submit_payout") {
          try {
            const out = await callPlatformApi({
              action: "request_payout",
              email: currentUserEmail,
              amount: Number((document.getElementById("payAmt") || {}).value || 0),
              destination: (document.getElementById("payDest") || {}).value || ""
            });
            currentState.payoutRequests = out.payoutRequests || [];
            render(currentState);
            showToast("BP payout request sent for Admin approval", false);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "join_published_comp") {
          try {
            const out = await callPlatformApi({
              action: "join_published_competition",
              competitionId: actEl.getAttribute("data-id") || "",
              email: currentUserEmail
            });
            if (out.wallet) currentState.wallet = out.wallet;
            if (out.tradingAccount) currentState.tradingAccount = out.tradingAccount;
            if (Array.isArray(out.users)) currentState.users = out.users;
            if (out.competitionLeaderboards) currentState.competitionLeaderboards = out.competitionLeaderboards;
            render(currentState);
            showToast("Competition bought & activated!", false);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "request_otp") {
          requestOtp();
        } else if (act === "verify_otp") {
          verifyOtp();
        } else if (act === "submit_kyc") {
          try {
            const out = await callPlatformApi({
              action: "submit_kyc",
              email: currentUserEmail,
              fullName: (document.getElementById("kycFullName") || {}).value || "",
              dob: (document.getElementById("kycDob") || {}).value || "",
              country: (document.getElementById("kycCountry") || {}).value || "India",
              stateName: (document.getElementById("kycState") || {}).value || "",
              city: (document.getElementById("kycCity") || {}).value || "",
              address: (document.getElementById("kycAddress") || {}).value || "",
              pincode: (document.getElementById("kycPincode") || {}).value || "",
              panNumber: (document.getElementById("kycPan") || {}).value || "",
              idType: (document.getElementById("kycIdType") || {}).value || "Aadhaar",
              idNumber: (document.getElementById("kycIdNumber") || {}).value || ""
            });
            if (Array.isArray(out.users)) currentState.users = out.users;
            render(currentState);
            showToast("KYC submitted for review", false);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "admin_decide_kyc") {
          try {
            const out = await callPlatformApi({
              action: "admin_decide_kyc",
              bpId: actEl.getAttribute("data-bpid") || "",
              decision: actEl.getAttribute("data-dec") || "verified"
            });
            if (Array.isArray(out.users)) currentState.users = out.users;
            if (Array.isArray((out && (typeof out !== "undefined" && out && out.audits)))) currentState.audits = (out && (typeof out !== "undefined" && out && out.audits));
            render(currentState);
            showToast("KYC status updated", false);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "create_ticket") {
          currentState.tickets.unshift({
            id: "TKT-" + String(Date.now()).slice(-4),
            subject: (document.getElementById("tktSubj") || {}).value || "Support",
            status: "open",
            adminNote: (document.getElementById("tktMsg") || {}).value || ""
          });
          render(currentState);
          showToast("Ticket raised", false);
        } else if (act === "mark_notif_read") {
          const n = (currentState.notifications || []).find(function (x) { return x.id === actEl.getAttribute("data-id"); });
          if (n) n.read = true;
          render(currentState);
        } else if (act === "admin_login") {
          const emailVal = (document.getElementById("adminEmailInput") || {}).value.trim().toLowerCase();
          const passVal = (document.getElementById("adminPassInput") || {}).value || "";
          fetch("/api/auth", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ step: "admin_login", email: emailVal, password: passVal })
          })
            .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
            .then(function (resObj) {
              if (resObj.ok && resObj.data && resObj.data.ok) {
                sessionStorage.setItem("bp_admin_token", resObj.data.adminToken || "active");
                sessionStorage.setItem("bp_admin_email", emailVal);
                if (Array.isArray(resObj.data.users)) currentState.users = resObj.data.users;
                document.getElementById("adminLoginGate").style.display = "none";
                document.getElementById("adminProtectedArea").style.display = "grid";
                document.getElementById("adminSessionLabel").textContent = "Authenticated as " + emailVal;
                render(currentState);
                showToast("Galaxy Admin unlocked", false);
              } else {
                document.getElementById("adminGateStatus").textContent = (resObj.data && resObj.data.error) || "Invalid Admin Email or Password";
                showToast((resObj.data && resObj.data.error) || "Invalid Admin Email or Password", true);
              }
            });
        } else if (act === "admin_logout") {
          sessionStorage.removeItem("bp_admin_token");
          sessionStorage.removeItem("bp_admin_email");
          document.getElementById("adminProtectedArea").style.display = "none";
          document.getElementById("adminLoginGate").style.display = "block";
          showToast("Galaxy Admin locked", false);
        } else if (act === "admin_search_bp") {
          renderAdminUsersTable((document.getElementById("adminBpSearchInput") || {}).value || "");
        } else if (act === "admin_inspect_bp") {
          const bpId = actEl.getAttribute("data-bpid") || "";
          const usr = (currentState.users || []).find(function (u) { return u.bpId === bpId; });
          const box = document.getElementById("adminSelectedUserBox");
          const targetInp = document.getElementById("userCashBpId");
          if (targetInp) targetInp.value = bpId;
          if (usr && box) {
            box.style.display = "block";
            box.textContent =
              "User: " + usr.bpId + " • Name: " + usr.name + " • Email: " + usr.email +
              " • BP Coins: " + (usr.walletBpc || 0) + " BP ($" + (usr.walletBpc || 0) + ")" +
              " • Active Competition: " + ((usr.activeCompetition && usr.activeCompetition.competitionName) || "None");
          }
        } else if (act === "admin_toggle_user_status") {
          try {
            const out = await callPlatformApi({ action: "toggle_user_status", bpId: actEl.getAttribute("data-bpid") || "" });
            currentState.users = out.users || [];
            currentState.audits = (out && (typeof out !== "undefined" && out && out.audits)) || [];
            render(currentState);
            showToast("User status updated", false);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "admin_user_cash") {
          try {
            const out = await callPlatformApi({
              action: "user_cash_adjust",
              bpId: (document.getElementById("userCashBpId") || {}).value || "",
              kind: actEl.getAttribute("data-kind") || "in",
              amount: Number((document.getElementById("userCashAmt") || {}).value || 0),
              reason: (document.getElementById("userCashReason") || {}).value || "Admin BP adjustment"
            });
            currentState.users = out.users || [];
            if (out.wallet) currentState.wallet = out.wallet;
            currentState.audits = (out && (typeof out !== "undefined" && out && out.audits)) || [];
            render(currentState);
            showToast("BP balance updated", false);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "admin_create_coupon") {
          try {
            const cpnKind = String((document.getElementById("cpnTypeSelect") || {}).value || "bonus").toLowerCase();
          const cpnUnit = String((document.getElementById("cpnUnitSelect") || {}).value || "percent").toLowerCase();
          const cpnNumVal = Number((document.getElementById("cpnValInput") || {}).value || 10);
          const mappedKind = cpnKind === "off"
            ? (cpnUnit === "rs" ? "OFF_FLAT" : "OFF_PERCENT")
            : (cpnUnit === "rs" ? "BONUS_BP" : "BONUS_PERCENT");
          const cpnCodeClean = String((document.getElementById("cpnCodeInput") || {}).value || "").trim().toUpperCase();
          const cpnMinBp = Number((document.getElementById("cpnMinTopupInput") || {}).value || 0);
          const cpnMaxUses = Number((document.getElementById("cpnMaxInput") || {}).value || 50);
          const cpnExpVal = (document.getElementById("cpnExpInput") || {}).value || "";

          const safeMaxUses = cpnMaxUses > 0 ? cpnMaxUses : 100;
          const localRow = {
            code: cpnCodeClean,
            discountType: mappedKind,
            unit: cpnUnit,
            value: cpnNumVal,
            minTopupBp: cpnMinBp,
            usedCount: 0,
            maxUses: safeMaxUses,
            expiresAt: cpnExpVal,
            active: true
          };
          try {
            await fetch("/api/coupons", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                code: cpnCodeClean,
                kind: mappedKind === "BONUS_PERCENT" ? "BONUS_BP" : mappedKind,
                value: cpnNumVal,
                scope: "WALLET"
              })
            });
            var localCpns = [];
            try { localCpns = JSON.parse(localStorage.getItem("bp_coupons_v3") || "[]"); } catch (_) { localCpns = []; }
            if (!Array.isArray(localCpns)) localCpns = [];
            var entryObj = { code: cpnCodeClean, kind: mappedKind, value: cpnNumVal, scope: "WALLET" };
            var fIdx = localCpns.findIndex(function (x) { return String(x.code || "").toUpperCase() === cpnCodeClean; });
            if (fIdx >= 0) localCpns[fIdx] = entryObj; else localCpns.unshift(entryObj);
            localStorage.setItem("bp_coupons_v3", JSON.stringify(localCpns));
          } catch (_) {}

          if (!Array.isArray(currentState.coupons)) currentState.coupons = [];
          currentState.coupons = currentState.coupons.filter(function (x) {
            return String(x && x.code || "").toUpperCase() !== cpnCodeClean;
          });
          currentState.coupons.unshift(localRow);
          render(currentState);

          try {
            const out = await callPlatformApi({
              action: "create_coupon",
              code: cpnCodeClean,
              discountType: mappedKind,
              unit: cpnUnit,
              value: cpnNumVal,
              minTopupBp: cpnMinBp,
              maxUses: safeMaxUses,
              expiresAt: cpnExpVal
            });
            if (out && Array.isArray((out && (typeof out !== "undefined" && out && out.coupons))) && (out && (typeof out !== "undefined" && out && out.coupons)).length) {
              currentState.coupons = (out && (typeof out !== "undefined" && out && out.coupons));
            }
            if (out && Array.isArray((out && (typeof out !== "undefined" && out && out.audits)))) {
              currentState.audits = (out && (typeof out !== "undefined" && out && out.audits));
            }
            render(currentState);
          } catch (err) {
            showToast((err && err.message) || "Saved coupon locally", true);
          }
            currentState.coupons = (out && (typeof out !== "undefined" && out && out.coupons)) || [];
            currentState.audits = (out && (typeof out !== "undefined" && out && out.audits)) || [];
            render(currentState);
            showToast("Detailed coupon created", false);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "admin_toggle_coupon" || act === "admin_delete_coupon") {
          try {
            const out = await callPlatformApi({
              action: act === "admin_delete_coupon" ? "delete_coupon" : "toggle_coupon",
              code: actEl.getAttribute("data-code") || ""
            });
            currentState.coupons = (out && (typeof out !== "undefined" && out && out.coupons)) || [];
            render(currentState);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "admin_rule_preset") {
          const preset = actEl.getAttribute("data-preset") || "standard";
          propRuleCatalog.forEach(function (r) {
            const chk = document.getElementById("rule_chk_" + r.key);
            if (!chk) return;
            if (preset === "clear") chk.checked = false;
            else if (preset === "strict") chk.checked = true;
            else chk.checked = (r.key === "dailyDd" || r.key === "maxDd" || r.key === "profitTarget" || r.key === "maxLeverage");
          });
        } else if (act === "admin_save_competition") {
          const rulesPayload = {};
          propRuleCatalog.forEach(function (r) {
            const chk = document.getElementById("rule_chk_" + r.key);
            const valEl = document.getElementById("rule_val_" + r.key);
            const usdEl = document.getElementById("rule_usd_" + r.key);
            rulesPayload[r.key] = {
              enabled: Boolean(chk && chk.checked),
              value: valEl ? Number(valEl.value || r.defaultVal) : r.defaultVal,
              dollar: usdEl ? Number(usdEl.value || 0) : 0
            };
          });
          try {
            const out = await callPlatformApi({
              action: "save_competition",
              name: (document.getElementById("cmpNameInput") || {}).value || "BharatPips $5K Challenge",
              entryFeeBp: Number((document.getElementById("cmpFeeInput") || {}).value || 15),
              startingCapital: Number((document.getElementById("cmpCapInput") || {}).value || 5000),
              published: ((document.getElementById("cmpPublishSelect") || {}).value || "true") === "true",
              rules: rulesPayload
            });
            currentState.competitions = out.competitions || [];
            currentState.competition = out.competition || null;
            if (out.competitionLeaderboards) currentState.competitionLeaderboards = out.competitionLeaderboards;
            currentState.audits = (out && (typeof out !== "undefined" && out && out.audits)) || [];
            render(currentState);
            showToast("Competition saved & published!", false);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "admin_toggle_comp") {
          try {
            const out = await callPlatformApi({
              action: "toggle_competition_publish",
              id: actEl.getAttribute("data-id") || "",
              published: actEl.getAttribute("data-pub") === "true"
            });
            currentState.competitions = out.competitions || [];
            currentState.competition = out.competition || null;
            render(currentState);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "admin_delete_comp") {
          try {
            const out = await callPlatformApi({ action: "delete_competition", id: actEl.getAttribute("data-id") || "" });
            currentState.competitions = out.competitions || [];
            currentState.competition = out.competition || null;
            render(currentState);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "approve_topup" || act === "reject_topup") {
          try {
            const out = await callPlatformApi({
              action: "admin_decide_topup",
              requestId: actEl.getAttribute("data-id") || "",
              decision: act === "approve_topup" ? "approved" : "rejected"
            });
            currentState.topupRequests = out.topupRequests || [];
            if (out.users) currentState.users = out.users;
            if (out.wallet) currentState.wallet = out.wallet;
            currentState.audits = (out && (typeof out !== "undefined" && out && out.audits)) || [];
            render(currentState);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "approve_payout" || act === "reject_payout") {
          try {
            const out = await callPlatformApi({
              action: "admin_decide_payout",
              payoutId: actEl.getAttribute("data-id") || "",
              decision: act === "approve_payout" ? "approved" : "rejected"
            });
            currentState.payoutRequests = out.payoutRequests || [];
            if (out.users) currentState.users = out.users;
            if (out.wallet) currentState.wallet = out.wallet;
            currentState.audits = (out && (typeof out !== "undefined" && out && out.audits)) || [];
            render(currentState);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "resolve_ticket") {
          const t = (currentState.tickets || []).find(function (x) { return x.id === actEl.getAttribute("data-id"); });
          if (t) t.status = "resolved";
          render(currentState);
        }
      });

      const pairSel = document.getElementById("pairSelect");
      const tfSel = document.getElementById("tfSelect");
      if (pairSel) {
        pairSel.addEventListener("change", function () {
          selectedPair = pairSel.value || "BTCUSDT";
          viewOffset = 0;
          fetchLiveCandles();
          connectKlineStream();
        });
      }
      if (tfSel) {
        tfSel.addEventListener("change", function () {
          selectedTf = tfSel.value || "1m";
          viewOffset = 0;
          fetchLiveCandles();
          connectKlineStream();
        });
      }

      window.addEventListener("resize", drawBtcChart);
      setInterval(drawBtcChart, 1000);
      setInterval(fetchLiveCandles, 5000);
      setInterval(fetchAllPairTickers, 6000);

      buildPropRulesBuilder();
      syncEntryAuthModal();
      render(currentState);
      selectMenuItem("trade");
      fetchLiveCandles();
      fetchAllPairTickers();
      connectKlineStream();

      if (sessionStorage.getItem("bp_admin_token") && sessionStorage.getItem("bp_admin_email") === "bharatpipsofficial@gmail.com") {
        document.getElementById("adminLoginGate").style.display = "none";
        document.getElementById("adminProtectedArea").style.display = "grid";
        document.getElementById("adminSessionLabel").textContent = "Authenticated as bharatpipsofficial@gmail.com";
      }

      fetch("/api/state")
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (data && (data.ok || data.wallet)) render(data);
        })
        .catch(function () {});

      const BP_CUSTOM_RULES_KEY = "bp_custom_rules_v1";
      function loadCustomRules() {
        try {
          const parsed = JSON.parse(localStorage.getItem(BP_CUSTOM_RULES_KEY) || "[]");
          return Array.isArray(parsed) ? parsed : [];
        } catch (_e) {
          return [];
        }
      }
      function saveCustomRules(list) {
        try { localStorage.setItem(BP_CUSTOM_RULES_KEY, JSON.stringify(list)); } catch (_e) {}
      }
      function normalizeRuleCategory(catRaw) {
        var s = String(catRaw || "").toLowerCase();
        if (s.indexOf("payout") !== -1 || s.indexOf("claim") !== -1 || s.indexOf("reward") !== -1 || s.indexOf("refund") !== -1) {
          return "payout";
        }
        if (s.indexOf("trade") !== -1 || s.indexOf("trading") !== -1 || s.indexOf("risk") !== -1 || s.indexOf("drawdown") !== -1) {
          return "trading";
        }
        return "tc";
      }

      function escapeHtmlSafe(v) {
        return String(v == null ? "" : v)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");
      }

      function splitEnglishAndHinglish(bodyText) {
        var rawText = String(bodyText || "").trim();
        if (!rawText) return { en: "", hi: "" };
        var idxPipe = rawText.indexOf("||");
        if (idxPipe !== -1) {
          return {
            en: rawText.slice(0, idxPipe).trim(),
            hi: rawText.slice(idxPipe + 2).trim()
          };
        }
        var m = rawText.match(/\bHinglish\b\s*[:\-]?\s*/i);
        if (m && typeof m.index === "number") {
          return {
            en: rawText.slice(0, m.index).trim(),
            hi: rawText.slice(m.index + m[0].length).trim()
          };
        }
        return { en: rawText, hi: "" };
      }

      function renderDynamicRulesEverywhere() {
        var list = loadCustomRules();
        var adminBox = document.getElementById("adminCustomRulesList");
        if (adminBox) {
          if (!list.length) {
            adminBox.innerHTML = '<span class="muted">No rules added from admin yet. Choose a category, enter rule title and English + Hinglish text to add directly into that section.</span>';
          } else {
            adminBox.innerHTML = list.map(function (r, idx) {
              var catKey = normalizeRuleCategory(r.category);
              var catLabel = catKey === "payout" ? "Payouts & Claims" : (catKey === "trading" ? "Trading & Risk" : "Terms & Conditions");
              return '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;padding:9px 0;border-bottom:1px solid rgba(148,163,184,0.14);">' +
                '<div><span class="badge" style="margin-right:6px;">' + escapeHtmlSafe(catLabel) + '</span><strong>' + escapeHtmlSafe(r.title || "Rule") + '</strong><div class="muted" style="font-size:12px;margin-top:3px;">' + escapeHtmlSafe(r.body || "") + '</div></div>' +
                '<button type="button" class="act-btn danger" style="padding:5px 11px;font-size:11px;flex-shrink:0;white-space:nowrap;" data-del-rule="' + idx + '">Remove</button>' +
              '</div>';
            }).join("");
          }
        }

        var tcGrid = document.getElementById("bp-cat-tc");
        var trGrid = document.getElementById("bp-cat-trading");
        var poGrid = document.getElementById("bp-cat-payout");

        [tcGrid, trGrid, poGrid].forEach(function (g) {
          if (!g) return;
          var oldCards = g.querySelectorAll("[data-admin-injected-rule='1']");
          for (var j = 0; j < oldCards.length; j++) {
            oldCards[j].remove();
          }
        });

        for (var i = 0; i < list.length; i++) {
          var r = list[i] || {};
          var catKey = normalizeRuleCategory(r.category);
          var gridEl = tcGrid;
          var accentColor = "#38BDF8";
          if (catKey === "trading") {
            gridEl = trGrid;
            accentColor = "#FBBF24";
          } else if (catKey === "payout") {
            gridEl = poGrid;
            accentColor = "#34D399";
          }
          if (!gridEl) continue;

          var parts = splitEnglishAndHinglish(r.body);
          var numStr = String(i + 6);
          if (numStr.length < 2) numStr = "0" + numStr;
          var titleText = escapeHtmlSafe(r.title || ("Rule " + numStr));
          var enText = escapeHtmlSafe(parts.en || r.body || "");
          var hiText = escapeHtmlSafe(parts.hi || "");

          var card = document.createElement("div");
          card.setAttribute("data-admin-injected-rule", "1");
          card.style.cssText = "background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.16);border-radius:12px;padding:14px;display:flex;flex-direction:column;justify-content:space-between;gap:10px;";
          card.innerHTML =
            '<div>' +
              '<div style="font-size:12px;font-weight:800;color:' + accentColor + ';margin-bottom:5px;">' + numStr + ' &bull; ' + titleText + '</div>' +
              '<div style="font-size:13px;font-weight:600;color:#F8FAFC;line-height:1.5;">' + enText + '</div>' +
            '</div>' +
            (hiText
              ? '<div style="background:rgba(52,211,153,0.08);border:1px solid rgba(52,211,153,0.2);border-radius:8px;padding:9px 11px;font-size:12px;color:#D1FAE5;line-height:1.45;">' + hiText + '</div>'
              : '');
          gridEl.appendChild(card);
        }
      }
      function renderOverviewOutcomeBuckets() {
        const accounts = Array.isArray(currentState.accounts) ? currentState.accounts : [];
        const breached = accounts.filter(function (a) { return String(a.status || "").toLowerCase() === "breached"; });
        const passed = accounts.filter(function (a) { return ["passed", "won", "winner"].includes(String(a.status || "").toLowerCase()); });
        const active = accounts.filter(function (a) { return !breached.includes(a) && !passed.includes(a); });

        const fmtList = function (arr, emptyMsg) {
          if (!arr.length) return emptyMsg;
          return arr.slice(0, 8).map(function (a) {
            const eq = Number(a.equity != null ? a.equity : (a.balance || 0)).toFixed(2);
            return '<div style="padding:5px 0;border-bottom:1px solid rgba(148,163,184,0.12);"><strong>' + String(a.userBpId || a.bpId || "User") + '</strong> • ' + String(a.competitionId || "Sim") + ' • <span class="num">$' + eq + '</span></div>';
          }).join("");
        };

        if (document.getElementById("ovBreachedCount")) document.getElementById("ovBreachedCount").textContent = String(breached.length);
        if (document.getElementById("ovActiveCount")) document.getElementById("ovActiveCount").textContent = String(active.length);
        if (document.getElementById("ovPassedCount")) document.getElementById("ovPassedCount").textContent = String(passed.length);
        if (document.getElementById("ovBreachedList")) document.getElementById("ovBreachedList").innerHTML = fmtList(breached, "No breached accounts yet.");
        if (document.getElementById("ovActiveList")) document.getElementById("ovActiveList").innerHTML = fmtList(active, "No active simulation accounts yet.");
        if (document.getElementById("ovPassedList")) document.getElementById("ovPassedList").innerHTML = fmtList(passed, "No passed/winning accounts yet.");
      }

      document.addEventListener("click", function (ev) {
        const target = ev.target && ev.target.closest ? ev.target.closest("button, .side-item, .act-btn") : null;
        if (target && (target.closest("#view-admin") || target.id === "nav-admin")) {
          target.style.boxShadow = "0 0 18px rgba(56,189,248,0.85), 0 0 32px rgba(16,185,129,0.55)";
          setTimeout(function () { if (target && target.style) target.style.boxShadow = ""; }, 260);
        }
        if (ev.target && ev.target.id === "adminAddRuleBtn") {
          const titleEl = document.getElementById("adminNewRuleTitle");
          const catEl = document.getElementById("adminNewRuleCategory");
          const bodyEl = document.getElementById("adminNewRuleBody");
          const tVal = titleEl ? String(titleEl.value || "").trim() : "";
          const bVal = bodyEl ? String(bodyEl.value || "").trim() : "";
          const cVal = catEl ? String(catEl.value || "Platform Rule") : "Platform Rule";
          if (!tVal || !bVal) {
            if (typeof showToast === "function") showToast("Please enter both Rule/T&C title and details.", true);
            return;
          }
          const next = loadCustomRules();
          next.unshift({ title: tVal, category: cVal, body: bVal, createdAt: new Date().toISOString() });
          saveCustomRules(next);
          if (titleEl) titleEl.value = "";
          if (bodyEl) bodyEl.value = "";
          renderDynamicRulesEverywhere();
          if (typeof showToast === "function") showToast("Published new " + cVal + " live!", false);
        }
        const delBtn = ev.target && ev.target.closest ? ev.target.closest("[data-del-rule]") : null;
        if (delBtn) {
          const idx = Number(delBtn.getAttribute("data-del-rule"));
          const next = loadCustomRules().filter(function (_item, i) { return i !== idx; });
          saveCustomRules(next);
          renderDynamicRulesEverywhere();
        }
      });

      setInterval(function () {
        renderDynamicRulesEverywhere();
        renderOverviewOutcomeBuckets();
      }, 1200);
      renderDynamicRulesEverywhere();
      renderOverviewOutcomeBuckets();

      const BP_OPS_EXP_KEY = "bp_ops_expenses_v1";
      function loadOpsExp() {
        try {
          const d = JSON.parse(localStorage.getItem(BP_OPS_EXP_KEY) || "[]");
          return Array.isArray(d) ? d : [];
        } catch (_e) { return []; }
      }
      function renderOpsExp() {
        const box = document.getElementById("opsExpList");
        if (!box) return;
        const list = loadOpsExp();
        if (!list.length) {
          box.innerHTML = '<span class="muted">No platform expenses logged yet. Track hosting, domain, or tool costs here for future reference.</span>';
          return;
        }
        const total = list.reduce(function (acc, item) { return acc + Number(item.amount || 0); }, 0);
        box.innerHTML = '<div style="margin-bottom:8px;font-weight:700;color:#38BDF8;">Total Logged Ops Cost: ₹' + total.toFixed(2) + '</div>' +
          list.map(function (item) {
            return '<div style="padding:5px 0;border-bottom:1px solid rgba(148,163,184,0.12);font-size:12.5px;"><strong>' + String(item.name) + '</strong> — <span class="num">₹' + Number(item.amount || 0).toFixed(2) + '</span> <span class="muted">(' + String(item.date || "") + ')</span></div>';
          }).join("");
      }
      document.addEventListener("click", function (ev) {
        if (ev.target && ev.target.id === "opsAddExpBtn") {
          const nEl = document.getElementById("opsExpName");
          const aEl = document.getElementById("opsExpAmt");
          const name = nEl ? String(nEl.value || "").trim() : "";
          const amount = aEl ? Number(aEl.value || 0) : 0;
          if (!name || amount <= 0) {
            if (typeof showToast === "function") showToast("Enter a valid expense name and amount.", true);
            return;
          }
          const next = loadOpsExp();
          next.unshift({ name: name, amount: amount, date: new Date().toLocaleDateString("en-IN") });
          try { localStorage.setItem(BP_OPS_EXP_KEY, JSON.stringify(next)); } catch (_e) {}
          if (nEl) nEl.value = "";
          if (aEl) aEl.value = "";
          renderOpsExp();
          if (typeof showToast === "function") showToast("Expense logged in Platform Ops.", false);
        }
      });
      renderOpsExp();

      document.addEventListener("click", function (ev) {
        const btn = ev.target && ev.target.closest ? ev.target.closest('[data-act="submit_topup"], [data-act="submit_payout"]') : null;
        if (!btn || btn.disabled) return;
        const origText = btn.textContent;
        btn.disabled = true;
        btn.textContent = "Processing...";
        setTimeout(function () {
          if (btn) {
            btn.disabled = false;
            btn.textContent = origText;
          }
        }, 900);
      });
    })();
  </script>
<script>
(function () {
  if (window.__bpMotionBound) return;
  window.__bpMotionBound = true;

  var reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reducedMotion) return;

  function revealTarget(_el) { /* no blink on click/scroll */ }

  function animateVisibleCards() {
    var items = document.querySelectorAll(".card, .panel, [class*='card']");
    items.forEach(function (el, i) {
      var rect = el.getBoundingClientRect();
      if (rect.top < window.innerHeight * 0.96 && rect.bottom > 0) {
        setTimeout(function () { revealTarget(el); }, Math.min(i * 35, 210));
      }
    });
  }

  document.addEventListener("click", function (ev) {
    var navEl = ev.target && ev.target.closest ? ev.target.closest("[data-nav]") : null;
    if (navEl) {
      setTimeout(animateVisibleCards, 60);
    }
  }, true);

  if ("IntersectionObserver" in window) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          revealTarget(entry.target);
          io.unobserve(entry.target);
        }
      });
    }, { threshold: 0.08 });

    document.querySelectorAll(".card, .panel, [class*='card']").forEach(function (el) {
      io.observe(el);
    });
  }

  window.addEventListener("DOMContentLoaded", function () {
    setTimeout(animateVisibleCards, 80);
  });
})();
</script>



<script>
(function () {
  if (window.__bpRulesForceOpenBound) return;
  window.__bpRulesForceOpenBound = true;

  var rulesModeActive = false;

  function applyRulesViewNow() {
    if (!rulesModeActive) return;
    var allViews = document.querySelectorAll(".screen-view, section[id^='view-']");
    allViews.forEach(function (sec) {
      if (sec.id === "view-rules") {
        sec.classList.add("active");
        sec.style.setProperty("display", "block", "important");
        sec.style.visibility = "visible";
        sec.style.opacity = "1";
      } else {
        sec.classList.remove("active");
        sec.style.setProperty("display", "none", "important");
      }
    });

    document.querySelectorAll(".side-item[data-nav]").forEach(function (btn) {
      btn.classList.toggle("active", btn.getAttribute("data-nav") === "rules");
    });

    var topPill = document.querySelector(".topbar .badge, header .badge, #activeViewBadge, #viewBadge");
    if (topPill) {
      topPill.textContent = "RULES & POLICIES";
    }

    if (typeof window.renderDynamicRulesEverywhere === "function") {
      window.renderDynamicRulesEverywhere();
    }
  }

  document.addEventListener("click", function (ev) {
    var target = ev.target && ev.target.closest ? ev.target.closest("[data-nav], .side-item") : null;
    if (!target) return;
    var navVal = target.getAttribute("data-nav") || (target.id === "nav-rules" ? "rules" : "");
    if (navVal === "rules") {
      window.__BP_JOURNAL_ACTIVE__ = false;
      rulesModeActive = true;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      applyRulesViewNow();
      setTimeout(applyRulesViewNow, 25);
      setTimeout(applyRulesViewNow, 120);
      setTimeout(applyRulesViewNow, 300);
    } else if (navVal) {
      rulesModeActive = false;
      var allViews = document.querySelectorAll(".screen-view, section[id^='view-']");
      allViews.forEach(function (sec) {
        sec.style.removeProperty("display");
      });
    }
  }, true);

  setInterval(function () {
    if (rulesModeActive) applyRulesViewNow();
  }, 500);
})();
</script>

<script src="https://unpkg.com/lightweight-charts@4.1.3/dist/lightweight-charts.standalone.production.js"></script>
<style id="bpTargetedCleanStyle">
  .side-nav .side-item,
  .side-nav .side-item.active,
  .side-nav #nav-admin,
  .side-nav #nav-admin.active {
    border-left: 3px solid transparent !important;
    background: transparent !important;
    box-shadow: none !important;
  }
  .side-nav .side-item.bp-active-nav,
  .side-nav #nav-admin.bp-active-nav {
    border-left: 3px solid #34D399 !important;
    background: rgba(30, 41, 59, 0.85) !important;
  }
</style>
<script>
(function () {
  if (window.__bpTargetedAppFixLoaded) return;
  window.__bpTargetedAppFixLoaded = true;

  var OWNER_ADMIN_EMAIL = "bharatpipsofficial@gmail.com";
  var KYC_STORE_KEY = "bp_kyc_records_by_user_v1";
  var LAST_UID_KEY = "bp_kyc_last_user_id_v1";

  var SIDEBAR_SEQUENCE = [
    "overview",
    "trade",
    "dashboard",
    "wallet",
    "competitions",
    "ranking",
    "auth",
    "rules",
    "tickets",
    "settings",
    "admin"
  ];

  function esc(v) {
    return String(v == null || v === "" ? "-" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /* ---------------- 1. SIDEBAR 1..11 ORDER + SINGLE ACTIVE + OWNER ADMIN ---------------- */
  function navSlug(btn) {
    var dn = String(btn.getAttribute("data-nav") || "").toLowerCase().trim();
    if (dn === "chart" || dn === "chart-trade") return "trade";
    if (dn === "kyc" || dn === "otp") return "auth";
    if (dn === "galaxy-admin") return "admin";
    if (SIDEBAR_SEQUENCE.indexOf(dn) !== -1) return dn;

    var id = String(btn.id || "").toLowerCase().replace(/^nav-/, "").trim();
    if (id === "chart" || id === "chart-trade") return "trade";
    if (id === "kyc" || id === "otp") return "auth";
    if (SIDEBAR_SEQUENCE.indexOf(id) !== -1) return id;
    return "";
  }

  function orderSideNav() {
    var navBox = document.querySelector(".side-nav");
    if (!navBox) return;
    var btns = Array.prototype.slice.call(navBox.querySelectorAll(".side-item, #nav-admin"));
    btns.sort(function (a, b) {
      var ia = SIDEBAR_SEQUENCE.indexOf(navSlug(a));
      var ib = SIDEBAR_SEQUENCE.indexOf(navSlug(b));
      return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    });
    for (var i = 0; i < btns.length; i++) {
      navBox.appendChild(btns[i]);
    }
  }

  function setActiveNavButton(targetBtn) {
    var navBox = document.querySelector(".side-nav");
    if (!navBox) return;
    var btns = Array.prototype.slice.call(navBox.querySelectorAll(".side-item, #nav-admin"));
    var chosen = targetBtn || null;
    if (!chosen) {
      for (var i = 0; i < btns.length; i++) {
        if (btns[i].classList.contains("bp-active-nav") || btns[i].classList.contains("active")) {
          chosen = btns[i];
          break;
        }
      }
    }
    if (!chosen && btns.length) chosen = btns[0];

    for (var j = 0; j < btns.length; j++) {
      btns[j].classList.remove("active");
      btns[j].classList.remove("bp-active-nav");
      btns[j].removeAttribute("aria-current");
    }
    if (chosen) {
      chosen.classList.add("active");
      chosen.classList.add("bp-active-nav");
      chosen.setAttribute("aria-current", "page");
    }
  }

  function getActiveUserEmail() {
    var pool = [
      window.currentUserEmail,
      window.userEmail,
      (window.currentState && window.currentState.user && window.currentState.user.email),
      (window.currentState && window.currentState.email)
    ];
    for (var i = 0; i < pool.length; i++) {
      if (pool[i] && String(pool[i]).trim()) return String(pool[i]).trim().toLowerCase();
    }
    var emInput = document.querySelector('input[type="email"]');
    if (emInput && String(emInput.value || "").trim()) return String(emInput.value).trim().toLowerCase();
    var m = (document.body ? document.body.innerText : "").match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    return m ? m[0].trim().toLowerCase() : "";
  }

  function applyGalaxyAdminLock() {
    var allowed = getActiveUserEmail() === OWNER_ADMIN_EMAIL.toLowerCase();
    var adminBtn = document.getElementById("nav-admin");
    if (adminBtn) {
      adminBtn.style.display = allowed ? "" : "none";
      if (!allowed) adminBtn.classList.remove("bp-active-nav", "active");
    }
    var adminView = document.getElementById("view-admin");
    if (adminView && !allowed) {
      adminView.style.display = "none";
    }
  }

  /* ---------------- 2. KYC PERSISTENCE + ADMIN USER ID LOOKUP ---------------- */
  function readKycMap() {
    try {
      var raw = localStorage.getItem(KYC_STORE_KEY);
      var obj = raw ? JSON.parse(raw) : {};
      return obj && typeof obj === "object" ? obj : {};
    } catch (_e) { return {}; }
  }

  function saveKycMap(map) {
    try { localStorage.setItem(KYC_STORE_KEY, JSON.stringify(map)); } catch (_e) {}
  }

  function currentBpId() {
    var m = (document.body ? document.body.innerText : "").match(/\bID:\s*([A-Za-z0-9_-]+)/);
    if (m && m[1]) return m[1].trim();
    try {
      var u = localStorage.getItem(LAST_UID_KEY);
      if (u) return u.trim();
    } catch (_e) {}
    return "BP001";
  }

  function snapshotKyc() {
    var uid = currentBpId();
    var map = readKycMap();
    var prev = map[uid.toUpperCase()] || {};
    function g(id, fb) {
      var el = document.getElementById(id);
      var v = el ? String(el.value || "").trim() : "";
      return v || fb || "";
    }
    map[uid.toUpperCase()] = {
      userId: uid,
      name: g("kycFullName", prev.name),
      dob: g("kycDob", prev.dob),
      country: g("kycCountry", prev.country || "India"),
      stateName: g("kycState", prev.stateName),
      city: g("kycCity", prev.city),
      address: g("kycAddress", prev.address),
      pincode: g("kycPincode", prev.pincode),
      pan: g("kycPan", prev.pan).toUpperCase(),
      idType: g("kycIdType", prev.idType || "Aadhaar"),
      idNumber: g("kycIdNumber", prev.idNumber),
      phone: g("kycPhone", prev.phone),
      instagram: g("kycInstaInput", prev.instagram),
      updatedAt: new Date().toLocaleString()
    };
    saveKycMap(map);
    try { localStorage.setItem(LAST_UID_KEY, uid.toUpperCase()); } catch (_e) {}
  }

  function restoreKyc() {
    var uid = currentBpId();
    var map = readKycMap();
    var rec = map[uid.toUpperCase()];
    if (!rec) {
      var ks = Object.keys(map);
      if (ks.length) rec = map[ks[0]];
    }
    if (!rec) return;
    function fillIfEmpty(id, val) {
      var el = document.getElementById(id);
      if (el && !String(el.value || "").trim() && val) el.value = val;
    }
    fillIfEmpty("kycFullName", rec.name);
    fillIfEmpty("kycDob", rec.dob);
    fillIfEmpty("kycCountry", rec.country);
    fillIfEmpty("kycState", rec.stateName);
    fillIfEmpty("kycCity", rec.city);
    fillIfEmpty("kycAddress", rec.address);
    fillIfEmpty("kycPincode", rec.pincode);
    fillIfEmpty("kycPan", rec.pan);
    fillIfEmpty("kycIdType", rec.idType);
    fillIfEmpty("kycIdNumber", rec.idNumber);
    fillIfEmpty("kycPhone", rec.phone);
    fillIfEmpty("kycInstaInput", rec.instagram);
  }

  function renderAdminKycLookup(rec, query) {
    var box = document.getElementById("adminKycResultCard");
    if (!box) return;
    if (!rec) {
      box.innerHTML = '<div class="info-box" style="padding:12px;border-radius:10px;"><strong>No KYC found for User ID:</strong> <span class="badge">' + esc(query) + '</span></div>';
      return;
    }
    box.innerHTML =
      '<div style="background:rgba(15,23,42,0.85);border:1px solid rgba(148,163,184,0.22);border-left:4px solid #34D399;border-radius:12px;padding:14px;">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">' +
          '<strong style="font-size:15px;">User ID: ' + esc(rec.userId) + '</strong>' +
          '<span class="badge">KYC RECORD</span>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px;font-size:13px;">' +
          '<div class="info-box" style="margin:0;padding:10px;"><div class="muted" style="font-size:11px;">FULL NAME</div><div style="font-weight:700;margin-top:2px;">' + esc(rec.name) + '</div></div>' +
          '<div class="info-box" style="margin:0;padding:10px;"><div class="muted" style="font-size:11px;">ID NUMBER (' + esc(rec.idType || "ID") + ')</div><div style="font-weight:700;margin-top:2px;">' + esc(rec.idNumber) + '</div></div>' +
          '<div class="info-box" style="margin:0;padding:10px;"><div class="muted" style="font-size:11px;">PAN NUMBER</div><div style="font-weight:700;margin-top:2px;">' + esc(rec.pan) + '</div></div>' +
          '<div class="info-box" style="margin:0;padding:10px;"><div class="muted" style="font-size:11px;">PHONE NUMBER</div><div style="font-weight:700;margin-top:2px;">' + esc(rec.phone) + '</div></div>' +
          '<div class="info-box" style="margin:0;padding:10px;"><div class="muted" style="font-size:11px;">INSTAGRAM ID (OPTIONAL)</div><div style="font-weight:700;margin-top:2px;">' + esc(rec.instagram || "Not provided") + '</div></div>' +
        '</div>' +
        '<div class="muted" style="font-size:11.5px;margin-top:10px;">Updated: ' + esc(rec.updatedAt) + '</div>' +
      '</div>';
  }

  function lookupKyc(rawQ) {
    var q = String(rawQ || "").trim();
    if (!q) return;
    var map = readKycMap();
    var rec = map[q.toUpperCase()] || null;
    if (!rec) {
      var ks = Object.keys(map);
      for (var i = 0; i < ks.length; i++) {
        var r = map[ks[i]];
        if (String(r.userId || "").toLowerCase() === q.toLowerCase() || String(r.phone || "") === q) {
          rec = r;
          break;
        }
      }
    }
    renderAdminKycLookup(rec, q);
  }

  /* ---------------- 3. TRADINGVIEW 2,100 CANDLES + ORDER LINES ---------------- */
  var tvChart = null;
  var tvSeries = null;
  var tvCandles = [];
  var tvOrderLines = [];
  var tvLevelLines = [];
  var tvLevelMode = false;
  var tvLoadSeq = 0;

  function intervalToSec(tfStr) {
    var s = String(tfStr || "1m").toLowerCase();
    if (s.indexOf("1m") !== -1) return 60;
    if (s.indexOf("5m") !== -1) return 300;
    if (s.indexOf("15m") !== -1) return 900;
    if (s.indexOf("1h") !== -1) return 3600;
    if (s.indexOf("4h") !== -1) return 14400;
    if (s.indexOf("1d") !== -1) return 86400;
    return 60;
  }

  function intervalToBinance(tfStr) {
    var s = String(tfStr || "1m").toLowerCase();
    if (s.indexOf("1m") !== -1) return "1m";
    if (s.indexOf("5m") !== -1) return "5m";
    if (s.indexOf("15m") !== -1) return "15m";
    if (s.indexOf("1h") !== -1) return "1h";
    if (s.indexOf("4h") !== -1) return "4h";
    if (s.indexOf("1d") !== -1) return "1d";
    return "1m";
  }

  function pairToBinanceSym(pairStr) {
    var p = String(pairStr || "BTC/USD").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (p.indexOf("BTC") !== -1) return "BTCUSDT";
    if (p.indexOf("ETH") !== -1) return "ETHUSDT";
    if (p.indexOf("SOL") !== -1) return "SOLUSDT";
    if (p.indexOf("BNB") !== -1) return "BNBUSDT";
    if (p.indexOf("XRP") !== -1) return "XRPUSDT";
    if (p.indexOf("DOGE") !== -1) return "DOGEUSDT";
    return p.endsWith("USDT") ? p : (p.endsWith("USD") ? p + "T" : p + "USDT");
  }

  function getMarketPrice() {
    var bodyTxt = document.body ? (document.body.innerText || "") : "";
    var syms = ["BTC", "ETH", "SOL", "BNB", "XRP", "DOGE"];
    var v = 46304.07;
    for (var si = 0; si < syms.length; si++) {
      var pos = bodyTxt.toUpperCase().indexOf(syms[si]);
      if (pos !== -1) {
        var win = bodyTxt.slice(pos, pos + 32);
        var dPos = win.indexOf("$");
        if (dPos !== -1) {
          var numStr = "";
          for (var ci = dPos + 1; ci < win.length; ci++) {
            var ch = win.charAt(ci);
            if ((ch >= "0" && ch <= "9") || ch === ".") numStr += ch;
            else if (numStr.length > 0) break;
          }
          var parsed = parseFloat(numStr);
          if (!isNaN(parsed) && parsed > 0) { v = parsed; break; }
        }
      }
    }
    return (!isNaN(v) && v > 0) ? v : 46304.07;
  }

  function getSelectedPairAndTf() {
    var chartSec = document.getElementById("view-chart") || document.body;
    var sels = Array.prototype.slice.call(chartSec.querySelectorAll("select"));
    var pair = "", tf = "";
    for (var i = 0; i < sels.length; i++) {
      var opts = Array.prototype.slice.call(sels[i].options || []);
      var all = opts.map(function (o) { return (o.textContent || "") + " " + (o.value || ""); }).join(" ").toLowerCase();
      var ch = sels[i].options[sels[i].selectedIndex];
      var txt = ch ? (ch.textContent || ch.value || "").trim() : "";
      if (!pair && (all.indexOf("btc") !== -1 || all.indexOf("eth") !== -1 || all.indexOf("sol") !== -1)) pair = txt;
      else if (!tf && (all.indexOf("candle") !== -1 || all.indexOf("1m") !== -1 || all.indexOf("15m") !== -1)) tf = txt;
    }
    return { pair: pair || "BTC / USD (Bitcoin)", tf: tf || "1m Candle" };
  }

  function build2100Candles(anchor, sec, key) {
    var count = 2100;
    var endP = anchor > 0 ? anchor : 46304.07;
    var nowS = Math.floor(Date.now() / 1000);
    nowS = nowS - (nowS % sec);
    var h = 2166136261;
    for (var k = 0; k < key.length; k++) { h ^= key.charCodeAt(k); h = Math.imul(h, 16777619); }
    function rnd() { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 1000000) / 1000000; }

    var closes = new Array(count);
    closes[count - 1] = endP;
    var vol = endP < 10 ? 0.004 : (endP < 500 ? 0.0028 : 0.0018);
    for (var i = count - 2; i >= 0; i--) {
      var pct = ((rnd() - 0.5) * 1.7 + Math.sin(i / 40) * 0.25) * vol;
      closes[i] = Math.max(0.0001, closes[i + 1] / (1 + pct));
    }

    var dec = endP < 1 ? 5 : (endP < 100 ? 3 : 2);
    var list = new Array(count);
    for (var j = 0; j < count; j++) {
      var c = closes[j];
      var o = j === 0 ? c : closes[j - 1];
      var hi = Math.max(o, c) + rnd() * c * vol * 0.85;
      var lo = Math.max(0.00005, Math.min(o, c) - rnd() * c * vol * 0.85);
      list[j] = { time: nowS - (count - 1 - j) * sec, open: Number(o.toFixed(dec)), high: Number(hi.toFixed(dec)), low: Number(lo.toFixed(dec)), close: Number(c.toFixed(dec)) };
    }
    return list;
  }

  function fetch2000Binance(sym, iv, seq) {
    var u1 = "https://api.binance.com/api/v3/klines?symbol=" + encodeURIComponent(sym) + "&interval=" + encodeURIComponent(iv) + "&limit=1000";
    return fetch(u1).then(function (r1) { return r1.ok ? r1.json() : null; }).then(function (b1) {
      if (!Array.isArray(b1) || !b1.length) return null;
      var u2 = u1 + "&endTime=" + encodeURIComponent(String(Math.max(0, Number(b1[0][0]) - 1)));
      return fetch(u2).then(function (r2) { return r2.ok ? r2.json() : b1; }).then(function (b2) {
        if (seq !== tvLoadSeq) return null;
        var all = (Array.isArray(b2) ? b2 : []).concat(b1);
        var map = Object.create(null);
        for (var i = 0; i < all.length; i++) {
          var row = all[i];
          if (!Array.isArray(row) || row.length < 5) continue;
          var s = Math.floor(Number(row[0]) / 1000);
          var o = parseFloat(row[1]), h = parseFloat(row[2]), l = parseFloat(row[3]), c = parseFloat(row[4]);
          if (!isNaN(s) && !isNaN(o) && !isNaN(h) && !isNaN(l) && !isNaN(c)) map[s] = { time: s, open: o, high: h, low: l, close: c };
        }
        var keys = Object.keys(map).map(Number).sort(function (a, b) { return a - b; });
        var bars = keys.map(function (k) { return map[k]; });
        return bars.length >= 200 ? bars : null;
      }).catch(function () { return null; });
    }).catch(function () { return null; });
  }

  function load2100Series() {
    if (!tvSeries) return;
    var ptf = getSelectedPairAndTf();
    var seq = ++tvLoadSeq;
    var sec = intervalToSec(ptf.tf);
    var iv = intervalToBinance(ptf.tf);
    var sym = pairToBinanceSym(ptf.pair);
    var anc = getMarketPrice();

    tvCandles = build2100Candles(anc, sec, sym + "_" + iv);
    tvSeries.setData(tvCandles);
    var stEl = document.getElementById("bpTvInfoText");
    if (stEl) stEl.textContent = ptf.pair + " (" + ptf.tf + ") • " + tvCandles.length + " historical candles • Close: " + tvCandles[tvCandles.length - 1].close;

    fetch2000Binance(sym, iv, seq).then(function (real) {
      if (seq !== tvLoadSeq || !real || !tvSeries) return;
      tvCandles = real;
      tvSeries.setData(tvCandles);
      if (stEl) stEl.textContent = ptf.pair + " (" + ptf.tf + ") • " + tvCandles.length + " historical candles • Live: " + tvCandles[tvCandles.length - 1].close;
    });
  }

  function showTradeLines(side, entry, sl, tp) {
    if (!tvSeries) return;
    for (var i = 0; i < tvOrderLines.length; i++) {
      try { tvSeries.removePriceLine(tvOrderLines[i]); } catch (_e) {}
    }
    tvOrderLines = [];
    var isBuy = String(side || "BUY").toUpperCase().indexOf("SELL") === -1;
    var e = Number(entry) > 0 ? Number(entry) : (tvCandles.length ? tvCandles[tvCandles.length - 1].close : 0);
    if (e > 0) {
      tvOrderLines.push(tvSeries.createPriceLine({
        price: e,
        color: isBuy ? "#10B981" : "#EF4444",
        lineWidth: 2,
        lineStyle: 0,
        axisLabelVisible: true,
        title: (isBuy ? "BUY " : "SELL ") + e.toFixed(2)
      }));
    }
    if (Number(sl) > 0) {
      tvOrderLines.push(tvSeries.createPriceLine({ price: Number(sl), color: "#F59E0B", lineWidth: 2, lineStyle: 2, axisLabelVisible: true, title: "SL " + Number(sl).toFixed(2) }));
    }
    if (Number(tp) > 0) {
      tvOrderLines.push(tvSeries.createPriceLine({ price: Number(tp), color: "#38BDF8", lineWidth: 2, lineStyle: 2, axisLabelVisible: true, title: "TP " + Number(tp).toFixed(2) }));
    }
  }

  function mountTradingViewIntoChartSection() {
    if (!window.LightweightCharts || document.getElementById("bpTvMountArea")) return;
    var chartView = document.getElementById("view-chart");
    var host = null;
    if (chartView) {
      var headings = chartView.querySelectorAll("h2, .card-title");
      for (var i = 0; i < headings.length; i++) {
        if ((headings[i].textContent || "").indexOf("Live Movable Multi-Pair Chart") !== -1) {
          host = headings[i].closest(".card") || headings[i].parentElement;
          break;
        }
      }
      if (!host) {
        var c = chartView.querySelector("canvas");
        if (c && c.parentElement) host = c.parentElement;
      }
    }
    if (!host) return;

    var oldCans = host.querySelectorAll("canvas");
    for (var j = 0; j < oldCans.length; j++) {
      oldCans[j].style.display = "none";
    }

    var bar = document.createElement("div");
    bar.id = "bpTvToolRow";
    bar.style.cssText = "display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin:8px 0;padding:8px 10px;background:rgba(15,23,42,0.9);border:1px solid rgba(148,163,184,0.22);border-radius:10px;font-size:12px;";
    bar.innerHTML =
      '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' +
        '<strong style="color:#34D399;">TradingView Pro</strong>' +
        '<button type="button" id="bpAddPriceLvl" class="act-btn" style="padding:4px 10px;font-size:11px;">+ Level Line</button>' +
        '<button type="button" id="bpClrPriceLvl" class="act-btn" style="padding:4px 10px;font-size:11px;">Clear Levels</button>' +
        '<button type="button" id="bpShowAll2100" class="act-btn" style="padding:4px 10px;font-size:11px;">Fit 2,100 Candles</button>' +
      '</div>' +
      '<div id="bpTvInfoText" class="muted" style="font-size:11.5px;">2,100 historical candles</div>';

    var mount = document.createElement("div");
    mount.id = "bpTvMountArea";
    mount.style.cssText = "width:100%;height:440px;border-radius:12px;overflow:hidden;border:1px solid rgba(148,163,184,0.22);background:#090D16;margin-bottom:10px;";

    var anchorCanvas = host.querySelector("canvas");
    if (anchorCanvas) {
      host.insertBefore(bar, anchorCanvas);
      host.insertBefore(mount, anchorCanvas);
    } else {
      host.appendChild(bar);
      host.appendChild(mount);
    }

    tvChart = window.LightweightCharts.createChart(mount, {
      width: mount.clientWidth || 760,
      height: 440,
      layout: { background: { type: "solid", color: "#090D16" }, textColor: "#CBD5E1" },
      grid: { vertLines: { color: "rgba(148,163,184,0.08)" }, horzLines: { color: "rgba(148,163,184,0.08)" } },
      crosshair: { mode: 0 },
      rightPriceScale: { borderColor: "rgba(148,163,184,0.2)" },
      timeScale: { borderColor: "rgba(148,163,184,0.2)", timeVisible: true, secondsVisible: false }
    });

    tvSeries = tvChart.addCandlestickSeries({
      upColor: "#10B981",
      downColor: "#EF4444",
      borderVisible: false,
      wickUpColor: "#10B981",
      wickDownColor: "#EF4444"
    });

    load2100Series();

    tvChart.subscribeClick(function (param) {
      if (!tvLevelMode || !param || !param.point || !tvSeries) return;
      var pv = tvSeries.coordinateToPrice(param.point.y);
      if (pv && !isNaN(pv)) {
        tvLevelLines.push(tvSeries.createPriceLine({ price: Number(pv.toFixed(2)), color: "#A78BFA", lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title: "Level " + Number(pv).toFixed(2) }));
      }
      tvLevelMode = false;
      var b = document.getElementById("bpAddPriceLvl");
      if (b) b.classList.remove("primary");
    });

    if (typeof ResizeObserver === "function") {
      new ResizeObserver(function () {
        if (tvChart && mount) tvChart.applyOptions({ width: mount.clientWidth || 760, height: 440 });
      }).observe(mount);
    }

    setInterval(function () {
      if (!tvSeries || !tvCandles.length) return;
      var last = tvCandles[tvCandles.length - 1];
      var tgt = getMarketPrice();
      var nextC = Number((last.close + (tgt - last.close) * 0.25 + (Math.random() - 0.5) * last.close * 0.0005).toFixed(2));
      var upd = { time: last.time, open: last.open, high: Math.max(last.high, nextC), low: Math.min(last.low, nextC), close: nextC };
      tvCandles[tvCandles.length - 1] = upd;
      tvSeries.update(upd);
    }, 1500);
  }

  document.addEventListener("input", function (ev) {
    if (ev && ev.target && ev.target.closest && ev.target.closest("#view-auth")) snapshotKyc();
  }, true);

  document.addEventListener("change", function (ev) {
    if (ev && ev.target && ev.target.closest && ev.target.closest("#view-chart") && ev.target.tagName === "SELECT") {
      mountTradingViewIntoChartSection();
      setTimeout(load2100Series, 40);
    }
  }, true);

  document.addEventListener("click", function (ev) {
    var navBtn = ev.target && ev.target.closest ? ev.target.closest(".side-nav .side-item, .side-nav #nav-admin") : null;
    if (navBtn) {
      if (navBtn.id === "nav-admin" && getActiveUserEmail() !== OWNER_ADMIN_EMAIL.toLowerCase()) {
        ev.preventDefault();
        ev.stopPropagation();
        applyGalaxyAdminLock();
        return;
      }
      setActiveNavButton(navBtn);
      setTimeout(function () {
        orderSideNav();
        setActiveNavButton(navBtn);
        applyGalaxyAdminLock();
        if (navSlug(navBtn) === "trade") mountTradingViewIntoChartSection();
      }, 30);
      return;
    }

    var btn = ev.target && ev.target.closest ? ev.target.closest("button") : null;
    if (!btn) return;

    if (btn.id === "bpAddPriceLvl") { tvLevelMode = !tvLevelMode; btn.classList.toggle("primary", tvLevelMode); return; }
    if (btn.id === "bpClrPriceLvl") {
      for (var i = 0; i < tvLevelLines.length; i++) { try { tvSeries.removePriceLine(tvLevelLines[i]); } catch (_e) {} }
      tvLevelLines = [];
      return;
    }
    if (btn.id === "bpShowAll2100") { if (tvChart) tvChart.timeScale().fitContent(); return; }
    if (btn.id === "adminKycLookupBtn") {
      var qInp = document.getElementById("adminKycLookupInput");
      lookupKyc(qInp ? qInp.value : "");
      return;
    }

    var up = String(btn.textContent || "").toUpperCase();
    if (up.indexOf("BUY / LONG") !== -1 || up.indexOf("SELL / SHORT") !== -1) {
      mountTradingViewIntoChartSection();
      var sl = 0, tp = 0;
      var inps = document.querySelectorAll("#view-chart input");
      for (var j = 0; j < inps.length; j++) {
        var ph = String(inps[j].placeholder || "").toLowerCase();
        var v = parseFloat(inps[j].value);
        if (!isNaN(v) && v > 0) {
          if (ph.indexOf("stop loss") !== -1) sl = v;
          if (ph.indexOf("take profit") !== -1) tp = v;
        }
      }
      showTradeLines(up.indexOf("SELL") !== -1 ? "SELL" : "BUY", tvCandles.length ? tvCandles[tvCandles.length - 1].close : getMarketPrice(), sl, tp);
    }
  }, true);

  function bootTargetedApp() {
    orderSideNav();
    setActiveNavButton(null);
    applyGalaxyAdminLock();
    restoreKyc();
    mountTradingViewIntoChartSection();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { setTimeout(bootTargetedApp, 150); setTimeout(bootTargetedApp, 700); });
  } else {
    setTimeout(bootTargetedApp, 150);
    setTimeout(bootTargetedApp, 700);
  }
})();
</script>

<style id="bpKycLockStyle">
  .bp-kyc-locked-field {
    opacity: 0.72 !important;
    cursor: not-allowed !important;
    border-color: rgba(245, 158, 11, 0.45) !important;
    background: rgba(15, 23, 42, 0.55) !important;
  }
</style>
<script>
(function () {
  if (window.__bpKycLockEditBound) return;
  window.__bpKycLockEditBound = true;

  var STORE_KEY = "bp_kyc_records_by_user_v1";
  var editUnlockedMode = false;

  function esc(v) {
    return String(v == null || v === "" ? "-" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function loadMap() {
    try {
      var r = localStorage.getItem(STORE_KEY);
      var o = r ? JSON.parse(r) : {};
      return o && typeof o === "object" ? o : {};
    } catch (_e) { return {}; }
  }

  function saveMap(m) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(m)); } catch (_e) {}
  }

  function renameOtpKycLabels() {
    var nodes = document.querySelectorAll("button, a, span, div, h1, h2, h3");
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.children && el.children.length > 0) continue;
      var txt = String(el.textContent || "").trim();
      if (/^OTP\s*&\s*KYC$/i.test(txt)) {
        el.textContent = "KYC";
      }
    }
  }

  function getActiveUid() {
    var m = (document.body ? document.body.innerText : "").match(/\bID:\s*([A-Za-z0-9_-]+)/);
    return m && m[1] ? m[1].trim().toUpperCase() : "BP001";
  }

  function parseSubmittedSummaryFromDom() {
    var txt = document.body ? (document.body.innerText || "") : "";
    var marker = "Submitted KYC:";
    var idx = txt.toLowerCase().indexOf(marker.toLowerCase());
    if (idx === -1) return null;
    var rest = txt.slice(idx + marker.length);
    var nl = rest.indexOf("\n");
    var line = (nl === -1 ? rest : rest.slice(0, nl)).trim();
    if (!line) return null;
    var parts = line.split("\u2022").map(function (s) { return s.trim(); });
    var rec = {
      name: parts[0] || "",
      dob: "",
      city: "",
      stateName: "",
      pan: "",
      idNumber: "",
      phone: "",
      instagram: "",
      address: "",
      pincode: ""
    };
    for (var i = 1; i < parts.length; i++) {
      var p = parts[i];
      if (p.toLowerCase().indexOf("dob:") === 0) rec.dob = p.slice(4).trim();
      else if (p.toLowerCase().indexOf("pan:") === 0) rec.pan = p.slice(4).trim();
      else if (p.toLowerCase().indexOf("aadhaar:") === 0) rec.idNumber = p.slice(8).trim();
      else if (p.toLowerCase().indexOf("id:") === 0) rec.idNumber = p.slice(3).trim();
      else if (p.toLowerCase().indexOf("phone:") === 0) rec.phone = p.slice(6).trim();
      else if (p.toLowerCase().indexOf("instagram:") === 0) rec.instagram = p.slice(10).trim();
      else if (p.toLowerCase().indexOf("insta:") === 0) rec.instagram = p.slice(6).trim();
      else if (p.indexOf(",") !== -1 && !rec.city) {
        var loc = p.split(",");
        rec.city = (loc[0] || "").trim();
        rec.stateName = (loc[1] || "").trim();
      }
    }
    return rec;
  }

  function getCurrentKycRecord() {
    var uid = getActiveUid();
    var map = loadMap();
    var rec = map[uid] || {};
    var parsed = parseSubmittedSummaryFromDom();
    if (parsed) {
      rec = Object.assign({}, parsed, rec);
    }
    function readVal(id) {
      var el = document.getElementById(id);
      return el && String(el.value || "").trim() ? String(el.value).trim() : "";
    }
    rec.name = readVal("kycFullName") || rec.name || "";
    rec.dob = readVal("kycDob") || rec.dob || "";
    rec.stateName = readVal("kycState") || rec.stateName || "";
    rec.city = readVal("kycCity") || rec.city || "";
    rec.address = readVal("kycAddress") || rec.address || "";
    rec.pincode = readVal("kycPincode") || rec.pincode || "";
    rec.pan = (readVal("kycPan") || rec.pan || "").toUpperCase();
    rec.idNumber = readVal("kycIdNumber") || rec.idNumber || "";
    rec.phone = readVal("kycPhone") || rec.phone || "";
    rec.instagram = readVal("kycInstaInput") || rec.instagram || "";
    map[uid] = rec;
    saveMap(map);
    return rec;
  }

  function isKycVerified() {
    var authSec = document.getElementById("view-auth");
    var scopeText = authSec ? authSec.innerText : (document.body ? document.body.innerText : "");
    var hasVerified = /\bVERIFIED\b/i.test(scopeText);
    var rec = getCurrentKycRecord();
    var hasCoreDetails = Boolean(rec && (rec.pan || rec.idNumber || rec.name));
    return Boolean(hasVerified && hasCoreDetails);
  }

  function lockPermanentIdentityFields() {
    var lockedIds = ["kycPan", "kycIdNumber", "kycPhone"];
    for (var i = 0; i < lockedIds.length; i++) {
      var el = document.getElementById(lockedIds[i]);
      if (!el) continue;
      el.setAttribute("readonly", "readonly");
      el.setAttribute("disabled", "disabled");
      el.classList.add("bp-kyc-locked-field");
    }
  }

  function setEditableFieldsState(allowEdit) {
    var authSec = document.getElementById("view-auth");
    if (!authSec) return;
    var lockedIds = ["kycPan", "kycIdNumber", "kycPhone"];
    var fields = authSec.querySelectorAll("input, select, textarea");
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      if (lockedIds.indexOf(f.id) !== -1) {
        f.setAttribute("disabled", "disabled");
        f.setAttribute("readonly", "readonly");
        f.classList.add("bp-kyc-locked-field");
      } else {
        if (allowEdit) {
          f.removeAttribute("disabled");
          f.removeAttribute("readonly");
          f.classList.remove("bp-kyc-locked-field");
        } else {
          f.setAttribute("disabled", "disabled");
          f.classList.add("bp-kyc-locked-field");
        }
      }
    }
  }

  function isDuplicateAadhaar(aadhaarVal) {
    var target = String(aadhaarVal || "").replace(/\s+/g, "").trim();
    if (!target) return false;
    var uid = getActiveUid();
    var map = loadMap();
    var keys = Object.keys(map);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].toUpperCase() === uid) continue;
      var other = map[keys[i]];
      var otherAadhaar = String((other && other.idNumber) || "").replace(/\s+/g, "").trim();
      if (otherAadhaar && otherAadhaar === target) {
        return true;
      }
    }
    return false;
  }

  function renderVerifiedKycCard() {
    var authSec = document.getElementById("view-auth");
    if (!authSec) return;

    var rec = getCurrentKycRecord();
    var verified = isKycVerified();
    var formContainer = document.getElementById("kycFullName") ? document.getElementById("kycFullName").closest("div.card, form, section") : null;

    var panel = document.getElementById("bpVerifiedKycPanel");
    if (!panel) {
      panel = document.createElement("div");
      panel.id = "bpVerifiedKycPanel";
      panel.style.cssText = "margin-top:14px;padding:16px;border-radius:12px;background:rgba(15,23,42,0.88);border:1px solid rgba(52,211,153,0.35);";
      authSec.appendChild(panel);
    }

    if (!verified) {
      panel.style.display = "none";
      if (formContainer) formContainer.style.display = "";
      lockPermanentIdentityFields();
      return;
    }

    // Hide blank refill form once verified unless user clicked Edit
    if (formContainer) {
      formContainer.style.display = editUnlockedMode ? "" : "none";
    }
    setEditableFieldsState(editUnlockedMode);

    panel.style.display = "block";
    panel.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px;">' +
        '<div>' +
          '<strong style="font-size:15px;color:#34D399;">KYC Verified — Submitted Details</strong>' +
          '<div class="muted" style="font-size:12px;margin-top:2px;">PAN, Aadhaar / ID Number, and Phone Number are locked. Click Edit to update unlocked details.</div>' +
        '</div>' +
        '<div style="display:flex;gap:8px;">' +
          '<button type="button" id="bpToggleEditKycBtn" class="act-btn" style="padding:6px 12px;font-size:12px;">' + (editUnlockedMode ? "Done Editing" : "Edit") + '</button>' +
          (editUnlockedMode ? '<button type="button" id="bpSaveEditedKycBtn" class="act-btn primary" style="padding:6px 12px;font-size:12px;">Save Changes</button>' : '') +
        '</div>' +
      '</div>' +
      '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px;font-size:13px;">' +
        '<div class="info-box" style="margin:0;padding:10px;"><div class="muted" style="font-size:11px;">FULL NAME</div><div style="font-weight:700;margin-top:2px;">' + esc(rec.name) + '</div></div>' +
        '<div class="info-box" style="margin:0;padding:10px;"><div class="muted" style="font-size:11px;">DATE OF BIRTH</div><div style="font-weight:700;margin-top:2px;">' + esc(rec.dob) + '</div></div>' +
        '<div class="info-box" style="margin:0;padding:10px;"><div class="muted" style="font-size:11px;">PAN NUMBER (LOCKED)</div><div style="font-weight:700;margin-top:2px;color:#FBBF24;">' + esc(rec.pan) + '</div></div>' +
        '<div class="info-box" style="margin:0;padding:10px;"><div class="muted" style="font-size:11px;">AADHAAR / ID NUMBER (LOCKED)</div><div style="font-weight:700;margin-top:2px;color:#FBBF24;">' + esc(rec.idNumber) + '</div></div>' +
        '<div class="info-box" style="margin:0;padding:10px;"><div class="muted" style="font-size:11px;">PHONE NUMBER (LOCKED)</div><div style="font-weight:700;margin-top:2px;color:#FBBF24;">' + esc(rec.phone) + '</div></div>' +
        '<div class="info-box" style="margin:0;padding:10px;"><div class="muted" style="font-size:11px;">INSTAGRAM ID (OPTIONAL)</div><div style="font-weight:700;margin-top:2px;">' + esc(rec.instagram || "Not provided") + '</div></div>' +
        '<div class="info-box" style="margin:0;padding:10px;"><div class="muted" style="font-size:11px;">CITY &amp; STATE</div><div style="font-weight:700;margin-top:2px;">' + esc([rec.city, rec.stateName].filter(Boolean).join(", ") || "-") + '</div></div>' +
        '<div class="info-box" style="margin:0;padding:10px;"><div class="muted" style="font-size:11px;">ADDRESS &amp; PIN</div><div style="font-weight:700;margin-top:2px;">' + esc([rec.address, rec.pincode].filter(Boolean).join(" - ") || "-") + '</div></div>' +
      '</div>';
  }

  document.addEventListener("click", function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest("button") : null;
    if (!btn) return;

    if (btn.id === "bpToggleEditKycBtn") {
      editUnlockedMode = !editUnlockedMode;
      renderVerifiedKycCard();
      return;
    }

    if (btn.id === "bpSaveEditedKycBtn") {
      getCurrentKycRecord();
      editUnlockedMode = false;
      renderVerifiedKycCard();
      return;
    }

    var lbl = String(btn.textContent || "").toUpperCase();
    if (lbl.indexOf("SUBMIT KYC") !== -1 || lbl.indexOf("VERIFY") !== -1) {
      var idInp = document.getElementById("kycIdNumber");
      if (idInp && isDuplicateAadhaar(idInp.value)) {
        ev.preventDefault();
        ev.stopPropagation();
        alert("Same Aadhaar / ID number se dobara verify ya submit nahi kiya ja sakta.");
        return;
      }
      setTimeout(function () {
        editUnlockedMode = false;
        renderVerifiedKycCard();
      }, 120);
    }
  }, true);

  function syncKycStateView() {
    renameOtpKycLabels();
    renderVerifiedKycCard();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      setTimeout(syncKycStateView, 150);
      setTimeout(syncKycStateView, 750);
    });
  } else {
    setTimeout(syncKycStateView, 150);
    setTimeout(syncKycStateView, 750);
  }
})();
</script>
<script>
(function () {
  if (window.__bpRankTicketKycFixLoaded) return;
  window.__bpRankTicketKycFixLoaded = true;

  var TICKET_STORE_KEY = "bp_support_tickets_sync_v1";

  function esc(v) {
    return String(v == null || v === "" ? "-" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function parseMoney(str) {
    var n = parseFloat(String(str || "").replace(/[^0-9.-]+/g, ""));
    return isNaN(n) ? 0 : n;
  }

  /* ---------------- 1. RANKING BY CAPITAL GROWTH % ---------------- */
  function recomputeLeaderboardByGrowth() {
    var rankSec = document.getElementById("view-ranking");
    if (!rankSec) return;
    var rows = Array.prototype.slice.call(rankSec.querySelectorAll("table tbody tr"));
    if (!rows.length) return;

    var entries = rows.map(function (tr, idx) {
      var cells = Array.prototype.slice.call(tr.children);
      var playerText = cells[1] ? cells[1].textContent.trim() : ("Player #" + (idx + 1));
      var retText = cells[2] ? cells[2].textContent.trim() : "0.00%";
      var ddText = cells[3] ? cells[3].textContent.trim() : "0.00%";
      var eqText = cells[4] ? cells[4].textContent.trim() : "$0";
      var stateText = cells[5] ? cells[5].textContent.trim() : "active";

      var eqVal = parseMoney(eqText);
      var retPct = parseFloat(retText.replace(/[^0-9.-]+/g, ""));
      if (isNaN(retPct)) retPct = 0;

      // If retPct is 0, check if account/position equity differs from default 10000
      var startCap = 10000;
      var st = window.currentState || window.appState || null;
      if (st) {
        var pool = []
          .concat(Array.isArray(st.accounts) ? st.accounts : [])
          .concat(Array.isArray(st.competitionAccounts) ? st.competitionAccounts : [])
          .concat(Array.isArray(st.leaderboards) ? st.leaderboards : []);
        for (var i = 0; i < pool.length; i++) {
          var item = pool[i];
          if (!item) continue;
          var labelMatch = playerText.indexOf(String(item.bpId || "")) !== -1 || playerText.indexOf(String(item.name || "")) !== -1;
          if (labelMatch) {
            var sCap = Number(item.startCapital || item.startingCapital || item.initialBalance || 10000);
            var curEq = Number(item.equity || item.currentEquity || item.balance || eqVal || sCap);
            if (sCap > 0) {
              startCap = sCap;
              eqVal = curEq;
              retPct = ((curEq - sCap) / sCap) * 100;
            }
          }
        }
      }

      if (retPct !== 0 && Math.abs(1 + retPct / 100) > 0.0001) {
        startCap = eqVal / (1 + retPct / 100);
      }

      var pnlDollar = eqVal - startCap;

      return {
        tr: tr,
        playerText: playerText,
        startCap: startCap,
        eqVal: eqVal,
        pnlDollar: pnlDollar,
        retPct: retPct,
        ddText: ddText,
        stateText: stateText
      };
    });

    entries.sort(function (a, b) {
      if (b.retPct !== a.retPct) return b.retPct - a.retPct;
      return b.eqVal - a.eqVal;
    });

    var tbody = rows[0].parentElement;
    if (!tbody) return;

    for (var r = 0; r < entries.length; r++) {
      var e = entries[r];
      var sign = e.retPct > 0 ? "+" : "";
      var pnlSign = e.pnlDollar > 0 ? "+" : (e.pnlDollar < 0 ? "-" : "");
      var color = e.retPct > 0 ? "#34D399" : (e.retPct < 0 ? "#F87171" : "#CBD5E1");

      e.tr.innerHTML =
        '<td style="font-weight:700;">#' + (r + 1) + '</td>' +
        '<td>' + esc(e.playerText) + '</td>' +
        '<td style="font-weight:700;color:' + color + ';">' + sign + e.retPct.toFixed(2) + '% <span class="muted" style="font-size:11px;font-weight:400;">(' + pnlSign + '$' + Math.abs(e.pnlDollar).toFixed(2) + ')</span></td>' +
        '<td>' + esc(e.ddText) + '</td>' +
        '<td><strong>$' + e.eqVal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '</strong> <span class="muted" style="font-size:11px;">(Start: $' + e.startCap.toLocaleString(undefined, { maximumFractionDigits: 0 }) + ')</span></td>' +
        '<td>' + esc(e.stateText) + '</td>';

      tbody.appendChild(e.tr);
    }
  }

  /* ---------------- 2. HIDE STEP 2 KYC FORM WHEN VERIFIED ---------------- */
  function hideVerifiedStep2KycForm() {
    var authSec = document.getElementById("view-auth");
    if (!authSec) return;
    var hasVerified = /\bVERIFIED\b/i.test(authSec.innerText || "");
    if (!hasVerified) return;

    var step2Heading = null;
    var hs = authSec.querySelectorAll("h2, h3, .card-title");
    for (var i = 0; i < hs.length; i++) {
      if ((hs[i].textContent || "").indexOf("Step 2: KYC Verification Details") !== -1) {
        step2Heading = hs[i];
        break;
      }
    }
    if (!step2Heading) return;

    // Walk up only to the inner Step 2 block/card (not the entire Step 1 + Step 2 wrapper)
    var node = step2Heading.parentElement;
    while (node && node !== authSec) {
      var txt = node.innerText || "";
      if (txt.indexOf("Step 1:") === -1 && (node.querySelector("#kycFullName") || node.querySelector("#kycIdNumber"))) {
        node.style.display = "none";
        return;
      }
      node = node.parentElement;
    }

    // Fallback: hide form elements directly after Step 2 heading until next heading
    var sib = step2Heading.nextElementSibling;
    while (sib) {
      if (/^H[1-3]$/i.test(sib.tagName)) break;
      sib.style.display = "none";
      sib = sib.nextElementSibling;
    }
    step2Heading.style.display = "none";
  }

  /* ---------------- 3. SUPPORT TICKETS SYNC TO ADMIN PANEL ---------------- */
  function readSyncedTickets() {
    try {
      var raw = localStorage.getItem(TICKET_STORE_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (_e) { return []; }
  }

  function writeSyncedTickets(arr) {
    try { localStorage.setItem(TICKET_STORE_KEY, JSON.stringify(arr)); } catch (_e) {}
  }

  function captureTicketFromForm() {
    var ticketSec = document.getElementById("view-tickets");
    if (!ticketSec) return;
    var inputs = Array.prototype.slice.call(ticketSec.querySelectorAll("input, textarea, select"));
    var subject = "", category = "General", message = "";
    for (var i = 0; i < inputs.length; i++) {
      var el = inputs[i];
      var v = String(el.value || "").trim();
      if (!v) continue;
      if (el.tagName === "SELECT") category = v;
      else if (el.tagName === "TEXTAREA") message = v;
      else if (!subject) subject = v;
    }
    if (!subject && !message) return;

    var uidMatch = (document.body ? document.body.innerText : "").match(/\bID:\s*([A-Za-z0-9_-]+)/);
    var bpId = uidMatch && uidMatch[1] ? uidMatch[1].trim() : "BP001";
    var list = readSyncedTickets();
    list.unshift({
      id: "TKT-" + String(Date.now()).slice(-6),
      bpId: bpId,
      category: category,
      subject: subject || "Support Request",
      message: message || subject,
      status: "OPEN",
      createdAt: new Date().toLocaleString()
    });
    writeSyncedTickets(list.slice(0, 100));
  }

  var DELETED_TKT_KEY = "bp_deleted_ticket_ids_v1";
  function readDeletedTicketIds() {
    try {
      var rawDel = localStorage.getItem(DELETED_TKT_KEY);
      var parsed = rawDel ? JSON.parse(rawDel) : [];
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch (_e) { return []; }
  }
  function markTicketDeleted(tid) {
    if (!tid) return;
    var s = new Set(readDeletedTicketIds());
    s.add(String(tid).trim());
    try { localStorage.setItem(DELETED_TKT_KEY, JSON.stringify(Array.from(s))); } catch (_e) {}
  }

  function renderTicketsInAdminView() {
    var adminSec = document.getElementById("view-admin");
    if (!adminSec) return;
    var delSet = new Set(readDeletedTicketIds());
    var list = readSyncedTickets().filter(function (t) {
      return t && !delSet.has(String(t.id || "").trim());
    });

    var box = document.getElementById("bpAdminSyncedTicketsBox");
    if (!box) {
      box = document.createElement("div");
      box.id = "bpAdminSyncedTicketsBox";
      box.style.cssText = "margin-top:14px;padding:14px;border-radius:12px;background:rgba(15,23,42,0.88);border:1px solid rgba(148,163,184,0.22);";
      adminSec.appendChild(box);
    }

    if (!list.length) {
      box.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;">' +
          '<strong style="font-size:14px;color:#38BDF8;">Raised User Tickets (0)</strong>' +
          '<span class="badge">LIVE SYNC</span>' +
        '</div>' +
        '<div class="muted" style="font-size:12px;margin-top:8px;">No raised user tickets remaining.</div>';
      return;
    }

    var rowsHtml = list.map(function (t) {
      var tidStr = String(t.id || "").trim();
      var subjStr = String(t.subject || "Support Ticket");
      return (
        '<div class="info-box" data-tkt-row="' + esc(tidStr) + '" style="margin-bottom:8px;padding:10px;border-radius:10px;">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">' +
            '<strong>' + esc(tidStr) + ' ? ' + esc(t.bpId) + ' (' + esc(t.category) + ')</strong>' +
            '<div style="display:flex;align-items:center;gap:6px;">' +

              '<button type="button" class="act-btn" style="padding:4px 10px;font-size:11px;" data-open-synced-tkt="' + esc(tidStr) + '" data-tkt-subj="' + esc(subjStr) + '">Open</button>' +
              '<button type="button" class="act-btn danger" style="padding:4px 10px;font-size:11px;" data-del-synced-tkt="' + esc(tidStr) + '">Delete</button>' +
            '</div>' +
          '</div>' +
          '<div style="font-weight:700;margin-top:4px;">' + esc(subjStr) + '</div>' +
          '<div style="font-size:12.5px;margin-top:2px;">' + esc(t.message) + '</div>' +
          '<div class="muted" style="font-size:11px;margin-top:4px;">' + esc(t.createdAt) + '</div>' +
        '</div>'
      );
    }).join("");

    box.innerHTML =
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap;">' +
        '<strong style="font-size:14px;color:#38BDF8;">Raised User Tickets (' + list.length + ')</strong>' +
        '<div style="display:flex;align-items:center;gap:8px;">' +
          '<button type="button" id="bpClearAllSyncedTicketsBtn" class="act-btn danger" style="padding:4px 10px;font-size:11px;">Delete All</button>' +
          '<span class="badge">LIVE SYNC</span>' +
        '</div>' +
      '</div>' + rowsHtml;
  }

  document.addEventListener("click", function (ev) {
    var tgt = ev.target && ev.target.closest ? ev.target : null;
    if (!tgt) return;

    var delBtn = tgt.closest("[data-del-synced-tkt]");
    if (delBtn) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      var tid = String(delBtn.getAttribute("data-del-synced-tkt") || "").trim();
      markTicketDeleted(tid);
      var remaining = readSyncedTickets().filter(function (x) {
        return x && String(x.id || "").trim() !== tid;
      });
      writeSyncedTickets(remaining);
      renderTicketsInAdminView();
      return;
    }

    var clearAllBtn = tgt.closest("#bpClearAllSyncedTicketsBtn");
    if (clearAllBtn) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      readSyncedTickets().forEach(function (x) {
        if (x && x.id) markTicketDeleted(String(x.id).trim());
      });
      writeSyncedTickets([]);
      renderTicketsInAdminView();
      return;
    }

    var openBtn = tgt.closest("[data-open-synced-tkt]");
    if (openBtn && typeof window.bpOpenAdminTicket === "function") {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      window.bpOpenAdminTicket(openBtn.getAttribute("data-open-synced-tkt") || "", openBtn.getAttribute("data-tkt-subj") || "");
    }
  }, true);

  document.addEventListener("click", function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest("button") : null;
    if (!btn) return;
    if (btn.closest && btn.closest("#view-tickets")) {
      var t = String(btn.textContent || "").toLowerCase();
      if (t.indexOf("raise") !== -1 || t.indexOf("submit") !== -1 || t.indexOf("send") !== -1 || t.indexOf("create") !== -1) {
        captureTicketFromForm();
        setTimeout(renderTicketsInAdminView, 120);
      }
    }
  }, true);

  function runFixes() {
    recomputeLeaderboardByGrowth();
    hideVerifiedStep2KycForm();
    renderTicketsInAdminView();
  }

  setInterval(runFixes, 3000);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { setTimeout(runFixes, 180); setTimeout(runFixes, 800); });
  } else {
    setTimeout(runFixes, 180);
    setTimeout(runFixes, 800);
  }
})();
</script>
<script>
(function () {
  if (window.__bpAdminStatsAndKycLookupBound) return;
  window.__bpAdminStatsAndKycLookupBound = true;

  var KYC_MAP_KEY = "bp_kyc_records_by_user_v1";
  var REG_EMAILS_KEY = "bp_registered_emails_v1";

  function esc(v) {
    return String(v == null || v === "" ? "-" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function getStoredKycMap() {
    try {
      var r = localStorage.getItem(KYC_MAP_KEY);
      var o = r ? JSON.parse(r) : {};
      return o && typeof o === "object" ? o : {};
    } catch (_e) { return {}; }
  }

  function getStoredEmailsMap() {
    try {
      var r = localStorage.getItem(REG_EMAILS_KEY);
      var o = r ? JSON.parse(r) : {};
      return o && typeof o === "object" ? o : {};
    } catch (_e) { return {}; }
  }

  function collectAllUsersAndKyc() {
    var byId = {};
    var st = window.currentState || window.appState || null;

    function mergeRecord(uidRaw, rec, extra) {
      var uid = String(uidRaw || (rec && (rec.bpId || rec.userId)) || "").trim().toUpperCase();
      if (!uid) return;
      rec = rec && typeof rec === "object" ? rec : {};
      extra = extra && typeof extra === "object" ? extra : {};
      var prev = byId[uid] || { bpId: uid, kyc: {} };
      var mergedKyc = Object.assign({}, prev.kyc || {}, rec, extra);
      byId[uid] = Object.assign({}, prev, {
        bpId: uid,
        name: mergedKyc.fullName || mergedKyc.legalName || mergedKyc.name || prev.name || "",
        email: mergedKyc.email || prev.email || "",
        phone: mergedKyc.phone || mergedKyc.phoneNumber || prev.phone || "",
        kyc: mergedKyc
      });
    }

    var dirRows = document.querySelectorAll("#view-admin table tbody tr");
    for (var i = 0; i < dirRows.length; i++) {
      var cells = dirRows[i].children;
      if (cells && cells.length >= 3) {
        var uid = String(cells[0].textContent || "").trim().toUpperCase();
        var uname = String(cells[1].textContent || "").trim();
        var uemail = String(cells[2].textContent || "").trim();
        if (/^BP\d+/i.test(uid)) {
          mergeRecord(uid, {}, { name: uname, email: uemail });
        }
      }
    }

    var emails = getStoredEmailsMap();
    Object.keys(emails).forEach(function (em) {
      var info = emails[em] || {};
      if (info.uid) {
        mergeRecord(info.uid, {}, { email: em, createdAt: info.updatedAt || Date.now() });
      }
    });

    var kycMap = getStoredKycMap();
// BP_MIRROR_STATE_KYC_TO_MAP
    try {
      if (st && Array.isArray(st.kycRequests)) {
        for (var mIdx = 0; mIdx < st.kycRequests.length; mIdx++) {
          var mItem = st.kycRequests[mIdx];
          if (mItem && mItem.bpId) {
            kycMap[String(mItem.bpId).trim().toUpperCase()] = Object.assign(
              {},
              kycMap[String(mItem.bpId).trim().toUpperCase()] || {},
              mItem
            );
          }
        }
        localStorage.setItem(KYC_MAP_KEY, JSON.stringify(kycMap));
      }
    } catch (_e) {}
    Object.keys(kycMap).forEach(function (rawUid) {
      mergeRecord(rawUid, kycMap[rawUid], {});
    });

    if (st && Array.isArray(st.users)) {
      for (var uIdx = 0; uIdx < st.users.length; uIdx++) {
        var uObj = st.users[uIdx];
        if (uObj && (uObj.kyc || uObj.panNumber || uObj.idNumber)) {
          mergeRecord(uObj.bpId, uObj.kyc || uObj, { email: uObj.email || "", name: uObj.name || "" });
        }
      }
    }

    if (st && Array.isArray(st.kycRequests)) {
      for (var k = 0; k < st.kycRequests.length; k++) {
        var kr = st.kycRequests[k];
        if (kr) mergeRecord(kr.bpId, kr, {});
      }
    }

    return Object.keys(byId).sort().map(function (k) { return byId[k]; });
  }

  function syncAdminUserCounts() {
    var adminSec = document.getElementById("view-admin");
    if (!adminSec) return;
    var users = collectAllUsersAndKyc();
    var totalCount = Math.max(1, users.length);

    var cards = adminSec.querySelectorAll("div, section, .card, .info-box");
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      if (c.children && c.children.length > 3) continue;
      var txt = String(c.textContent || "");
      if (
        txt.indexOf("Total Registrations") !== -1 ||
        txt.indexOf("New Users (24h)") !== -1 ||
        txt.indexOf("Total Users") !== -1 ||
        txt.indexOf("Active Users") !== -1
      ) {
        var numNodes = c.querySelectorAll("strong, b, h1, h2, h3, h4, span, div");
        for (var j = 0; j < numNodes.length; j++) {
          var nn = numNodes[j];
          if (nn.children && nn.children.length > 0) continue;
          if (/^\d+$/.test(String(nn.textContent || "").trim())) {
            nn.textContent = String(totalCount);
            break;
          }
        }
      }
    }
  }

  function ensureKycLookupResultBox() {
    var headings = document.querySelectorAll("h1, h2, h3, h4, div, span");
    var anchorCard = null;
    for (var i = 0; i < headings.length; i++) {
      if ((headings[i].textContent || "").indexOf("KYC Details Lookup by User ID") !== -1) {
        anchorCard = headings[i].closest(".card, section, div") || headings[i].parentElement;
        break;
      }
    }
    if (!anchorCard) return null;

    var box = document.getElementById("bpKycLookupResultBox");
    if (!box) {
      box = document.createElement("div");
      box.id = "bpKycLookupResultBox";
      box.style.cssText = "position:static;float:none;width:100%;box-sizing:border-box;margin-top:10px;margin-bottom:14px;padding:12px;border-radius:10px;background:rgba(15,23,42,0.88);border:1px solid rgba(148,163,184,0.25);font-size:13px;clear:both;";
      anchorCard.insertAdjacentElement("afterend", box);
    } else if (box.previousElementSibling !== anchorCard) {
      box.style.position = "static";
      box.style.float = "none";
      box.style.width = "100%";
      box.style.clear = "both";
      anchorCard.insertAdjacentElement("afterend", box);
    }
    return box;
  }

  function formatKycCard(u) {
    var k = u.kyc || {};
    var fullName = k.fullName || k.name || u.name || "-";
    var dob = k.dob || "-";
    var pan = k.panNumber || k.pan || "-";
    var idNum = k.idNumber || k.idDocumentNumber || "-";
    var phone = k.phone || k.phoneNumber || u.phone || "-";
    var insta = k.instagram || k.instagramId || "-";
    var loc = [k.city, k.stateName].filter(Boolean).join(", ") || "-";
    var addr = [k.address, k.pincode].filter(Boolean).join(" - ") || "-";

    return (
      '<div style="padding:10px;margin-bottom:8px;border-radius:8px;background:rgba(30,41,59,0.65);border:1px solid rgba(148,163,184,0.16);">' +
        '<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
          '<strong>' + esc(u.bpId) + ' — ' + esc(fullName) + '</strong>' +
          '<span class="badge">' + esc(u.email || k.email || "-") + '</span>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px;margin-top:8px;font-size:12px;">' +
          '<div><span class="muted">DOB:</span> <strong>' + esc(dob) + '</strong></div>' +
          '<div><span class="muted">PAN:</span> <strong>' + esc(pan) + '</strong></div>' +
          '<div><span class="muted">Aadhaar / ID:</span> <strong>' + esc(idNum) + '</strong></div>' +
          '<div><span class="muted">Phone:</span> <strong>' + esc(phone) + '</strong></div>' +
          '<div><span class="muted">Instagram:</span> <strong>' + esc(insta) + '</strong></div>' +
          '<div><span class="muted">City / State:</span> <strong>' + esc(loc) + '</strong></div>' +
          '<div style="grid-column:1/-1;"><span class="muted">Address / PIN:</span> <strong>' + esc(addr) + '</strong></div>' +
        '</div>' +
      '</div>'
    );
  }

  function runKycLookup(showAll) {
    var box = ensureKycLookupResultBox();
    if (!box) return;
    var all = collectAllUsersAndKyc();
    var inp = document.querySelector('input[placeholder*="BP001"], input[id*="kycLookup"], input[id*="KycLookup"]');
    var q = showAll ? "" : String((inp && inp.value) || "").trim().toUpperCase();

    var matches = all.filter(function (u) {
      if (!q) return Boolean(u.kyc && (u.kyc.panNumber || u.kyc.pan || u.kyc.idNumber || u.kyc.fullName || u.kyc.name));
      return String(u.bpId || "").toUpperCase().indexOf(q) !== -1 ||
             String(u.name || "").toUpperCase().indexOf(q) !== -1 ||
             String(u.email || "").toUpperCase().indexOf(q) !== -1;
    });

    if (!matches.length) {
      box.innerHTML = '<div class="muted">No KYC records found for ' + esc(q || "submitted users") + '.</div>';
      return;
    }

    box.innerHTML = matches.map(formatKycCard).join("");
  }

  document.addEventListener("click", function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest("button") : null;
    if (!btn) return;
    var lbl = String(btn.textContent || "").trim().toUpperCase();
    if (lbl.indexOf("SEARCH USER KYC") !== -1) {
      setTimeout(function () { runKycLookup(false); }, 60);
    } else if (lbl.indexOf("ALL SUBMITTED KYC") !== -1) {
      setTimeout(function () { runKycLookup(true); }, 60);
    }
  }, true);

  function tick() {
    syncAdminUserCounts();
    var box = document.getElementById("bpKycLookupResultBox");
    if (box && box.innerHTML.trim() !== "") {
      runKycLookup(false);
    }
  }

  setInterval(tick, 3000);
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { setTimeout(tick, 200); });
  } else {
    setTimeout(tick, 200);
  }
})();
</script>

<script>
(function () {
  function toFiniteNum(v) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && !isNaN(Number(v.trim()))) return Number(v.trim());
    return null;
  }

  function extractBp(obj, depth) {
    if (!obj || typeof obj !== "object" || depth > 3) return null;
    const keys = ["bpBalance", "bp_balance", "bpCoins", "bp_coins", "bp"];
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) {
        const n = toFiniteNum(obj[k]);
        if (n !== null) return n;
      }
    }
    for (const k of Object.keys(obj)) {
      if (/bp|wallet|coin/i.test(k) && obj[k] && typeof obj[k] === "object") {
        const sub = extractBp(obj[k], depth + 1);
        if (sub !== null) return sub;
      }
    }
    return null;
  }

  function getBpValue() {
    const roots = [window.__BP_STATE__, window.BP_STATE__, window.appState, window.state];
    for (const r of roots) {
      const val = extractBp(r, 0);
      if (val !== null) return val;
    }
    return 0;
  }

  function refreshBpPill() {
    const el = document.getElementById("bp-coin-amount");
    if (!el) return;
    const next = String(getBpValue());
    if (el.textContent !== next) el.textContent = next;
  }

  document.addEventListener("DOMContentLoaded", refreshBpPill);
  setInterval(refreshBpPill, 800);
})();
</script>













<script>
(function () {
  if (window.__bpCleanNormalDeskLoaded) return;
  window.__bpCleanNormalDeskLoaded = true;

  const MAX_24H = 5;
  const WINDOW_24H_MS = 24 * 60 * 60 * 1000;
  const CHAT_KEY = "bharatpips_desk_chats_v2";
  let selectedTicketId = "";
  let currentContext = "user"; // "user" in Tickets & Alerts, "admin" when opened from Admin Panel

  function loadChats() {
    try {
      const raw = localStorage.getItem(CHAT_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function saveChats(obj) {
    try {
      localStorage.setItem(CHAT_KEY, JSON.stringify(obj));
      if (window.__BP_STATE__ && typeof window.__BP_STATE__ === "object") {
        window.__BP_STATE__.deskChats = obj;
      }
      if (typeof window.persistState === "function") {
        window.persistState();
      }
    } catch (_) {}
  }

  function getUserId() {
    return (
      window.__BP_STATE__?.user?.id ||
      window.__BP_STATE__?.user?.email ||
      document.body?.innerText?.match(/ID:\s*([A-Za-z0-9_-]+)/)?.[1] ||
      "BP001"
    );
  }

  function count24hUserMsgs(uid) {
    const chats = loadChats();
    const cutoff = Date.now() - WINDOW_24H_MS;
    let total = 0;
    Object.keys(chats).forEach(function (tid) {
      const list = Array.isArray(chats[tid]) ? chats[tid] : [];
      list.forEach(function (m) {
        if (
          m &&
          m.from === "user" &&
          String(m.userId || uid) === String(uid) &&
          Number(m.ts || 0) >= cutoff
        ) {
          total += 1;
        }
      });
    });
    return total;
  }

  function notifyUser(title, text) {
    try {
      const st = window.currentState || window.__BP_STATE__;
      if (!st) return;
      st.notifications = Array.isArray(st.notifications) ? st.notifications : [];
      st.notifications.unshift({
        id: "notif_" + Date.now(),
        title: title,
        body: text,
        read: false
      });
      if (typeof window.render === "function") window.render(st);
    } catch (_) {}
  }

  function syncUnreadBadge() {
    try {
      const st = window.currentState || window.__BP_STATE__;
      const badge = document.getElementById("notifBadge");
      if (!badge || !st || !Array.isArray(st.notifications)) return;
      const unread = st.notifications.filter(function (n) { return !n.read; }).length;
      badge.textContent = unread + " Unread";
    } catch (_) {}
  }

  function ensureUserChatCard() {
    const viewTickets = document.getElementById("view-tickets");
    if (!viewTickets) return null;

    const cardHead = viewTickets.querySelector(".card-head");
    if (cardHead && !document.getElementById("bp-24h-quota-pill")) {
      const pill = document.createElement("span");
      pill.id = "bp-24h-quota-pill";
      pill.className = "badge";
      pill.style.cssText =
        "background:#0F172A;color:#CBD5E1;border:1px solid rgba(148,163,184,0.22);font-size:11px;font-weight:600;padding:4px 10px;border-radius:999px;";
      cardHead.appendChild(pill);
    }

    let card = document.getElementById("bp-user-ticket-chat-card");
    if (!card) {
      card = document.createElement("div");
      card.id = "bp-user-ticket-chat-card";
      card.className = "card";
      card.style.cssText = "display:flex;flex-direction:column;gap:12px;";
      card.innerHTML = [
        '<div class="card-head" style="margin-bottom:0;">',
        '  <div>',
        '    <h2 class="card-title" id="bp-user-chat-title" style="margin:0;">Support Chat</h2>',
        '    <div id="bp-user-chat-sub" style="font-size:12px;color:#94A3B8;margin-top:3px;">Select a ticket to view conversation</div>',
        '  </div>',
        '  <span class="badge">SUPPORT</span>',
        '</div>',
        '<div id="bp-user-chat-list" style="min-height:190px;max-height:280px;overflow-y:auto;padding:12px;border-radius:10px;background:#0B1120;border:1px solid rgba(148,163,184,0.16);display:flex;flex-direction:column;gap:8px;"></div>',
        '<div style="display:flex;gap:8px;align-items:center;">',
        '  <input id="bp-user-chat-input" type="text" placeholder="Write a message..." style="flex:1;padding:9px 12px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:13px;" />',
        '  <button type="button" id="bp-user-chat-send" class="act-btn primary">Send</button>',
        '</div>'
      ].join("");

      viewTickets.appendChild(card);

      document.getElementById("bp-user-chat-send").addEventListener("click", function () {
        sendMessageFrom("user");
      });
      document.getElementById("bp-user-chat-input").addEventListener("keydown", function (e) {
        if (e.key === "Enter") {
          e.preventDefault();
          sendMessageFrom("user");
        }
      });
    }

    return card;
  }

  function ensureAdminReplyDrawer() {
    let drawer = document.getElementById("bp-admin-ticket-drawer");
    if (drawer) return drawer;

    drawer = document.createElement("div");
    drawer.id = "bp-admin-ticket-drawer";
    drawer.style.cssText =
      "position:fixed;inset:0;z-index:9999;display:none;align-items:center;justify-content:center;background:rgba(2,6,23,0.75);padding:16px;";

    drawer.innerHTML = [
      '<div style="width:100%;max-width:540px;background:#0F172A;border:1px solid rgba(148,163,184,0.24);border-radius:14px;overflow:hidden;box-shadow:0 24px 60px rgba(0,0,0,0.65);color:#F8FAFC;">',
      '  <div style="display:flex;align-items:center;justify-content:space-between;padding:13px 16px;border-bottom:1px solid rgba(148,163,184,0.16);background:#111827;">',
      '    <div>',
      '      <div id="bp-adm-tkt-title" style="font-size:15px;font-weight:700;">Ticket</div>',
      '      <div id="bp-adm-tkt-sub" style="font-size:12px;color:#94A3B8;margin-top:2px;">Admin Ticket Thread & Reply</div>',
      '    </div>',
      '    <button type="button" id="bp-adm-tkt-close" style="padding:6px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.25);background:#1E293B;color:#F8FAFC;cursor:pointer;font-size:12px;">Close</button>',
      '  </div>',
      '  <div id="bp-adm-tkt-list" style="max-height:300px;overflow-y:auto;padding:14px 16px;display:flex;flex-direction:column;gap:8px;background:#0B1120;"></div>',
      '  <div style="padding:12px 16px;border-top:1px solid rgba(148,163,184,0.16);background:#111827;display:flex;gap:8px;align-items:center;">',
      '    <input id="bp-adm-tkt-input" type="text" placeholder="Write admin reply..." style="flex:1;padding:9px 12px;border-radius:8px;border:1px solid rgba(148,163,184,0.25);background:#0F172A;color:#F8FAFC;font-size:13px;" />',
      '    <button type="button" id="bp-adm-tkt-send" style="padding:9px 14px;border-radius:8px;border:none;background:#10B981;color:#052E16;font-weight:700;cursor:pointer;font-size:13px;">Reply</button>',
      '  </div>',
      '</div>'
    ].join("");

    document.body.appendChild(drawer);

    document.getElementById("bp-adm-tkt-close").addEventListener("click", function () {
      drawer.style.display = "none";
    });
    drawer.addEventListener("click", function (e) {
      if (e.target === drawer) drawer.style.display = "none";
    });
    document.getElementById("bp-adm-tkt-send").addEventListener("click", function () {
      sendMessageFrom("admin");
    });
    document.getElementById("bp-adm-tkt-input").addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        sendMessageFrom("admin");
      }
    });

    return drawer;
  }

  function renderBubbleList(container, msgs, perspective) {
    if (!container) return;
    const uid = getUserId();
    container.innerHTML = "";

    if (!msgs || !msgs.length) {
      container.innerHTML = '<div style="color:#94A3B8;font-size:13px;text-align:center;padding:24px 10px;">No messages yet.</div>';
      return;
    }

    msgs.forEach(function (m) {
      const mine = m.from === perspective;
      const bubble = document.createElement("div");
      bubble.style.cssText =
        "max-width:78%;padding:9px 12px;border-radius:12px;font-size:13px;line-height:1.45;" +
        (mine
          ? "align-self:flex-end;background:rgba(16,185,129,0.18);border:1px solid rgba(16,185,129,0.42);color:#ECFDF5;border-bottom-right-radius:3px;"
          : "align-self:flex-start;background:#1E293B;border:1px solid rgba(148,163,184,0.24);color:#F8FAFC;border-bottom-left-radius:3px;");

      const meta = document.createElement("div");
      meta.style.cssText = "font-size:11px;opacity:0.75;margin-bottom:3px;font-weight:600;";
      const author = m.from === "admin" ? "Support" : "User (" + (m.userId || uid) + ")";
      meta.textContent = (mine ? "You" : author) + (m.time ? " - " + m.time : "");

      const body = document.createElement("div");
      body.textContent = m.text || "";

      bubble.appendChild(meta);
      bubble.appendChild(body);
      container.appendChild(bubble);
    });

    container.scrollTop = container.scrollHeight;
  }

  function renderAllViews() {
    ensureUserChatCard();
    const uid = getUserId();
    const used = count24hUserMsgs(uid);
    const pill = document.getElementById("bp-24h-quota-pill");
    if (pill) pill.textContent = "24h Quota: " + used + "/" + MAX_24H;

    const chats = loadChats();
    const msgs = selectedTicketId && Array.isArray(chats[selectedTicketId]) ? chats[selectedTicketId] : [];

    const userTitle = document.getElementById("bp-user-chat-title");
    const userSub = document.getElementById("bp-user-chat-sub");
    if (userTitle) userTitle.textContent = selectedTicketId ? "Ticket #" + selectedTicketId : "Support Chat";
    if (userSub) {
      userSub.textContent = selectedTicketId
        ? "24h Messages: " + used + "/" + MAX_24H + " used"
        : "Select a ticket to view messages and reply";
    }
    renderBubbleList(document.getElementById("bp-user-chat-list"), msgs, "user");

    const drawer = document.getElementById("bp-admin-ticket-drawer");
    if (drawer && drawer.style.display === "flex" && selectedTicketId) {
      const admTitle = document.getElementById("bp-adm-tkt-title");
      if (admTitle) admTitle.textContent = "Ticket #" + selectedTicketId;
      renderBubbleList(document.getElementById("bp-adm-tkt-list"), msgs, "admin");
    }
  }

  function sendMessageFrom(sender) {
    const input =
      sender === "admin"
        ? document.getElementById("bp-adm-tkt-input")
        : document.getElementById("bp-user-chat-input");
    if (!input) return;
    const text = (input.value || "").trim();
    if (!text) return;

    if (!selectedTicketId) {
      alert("Please select or open a ticket first.");
      return;
    }

    const uid = getUserId();
    if (sender === "user") {
      const used = count24hUserMsgs(uid);
      if (used >= MAX_24H) {
        alert("24 hours limit reached: maximum 5 messages allowed per 24 hours.");
        return;
      }
    }

    const chats = loadChats();
    chats[selectedTicketId] = Array.isArray(chats[selectedTicketId]) ? chats[selectedTicketId] : [];
    chats[selectedTicketId].push({
      from: sender,
      userId: sender === "admin" ? "ADMIN" : uid,
      text: text,
      ts: Date.now(),
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    });
    saveChats(chats);
    input.value = "";

    if (sender === "admin") {
      notifyUser("Support Reply", "New reply on Ticket #" + selectedTicketId + ": " + text);
    }

    renderAllViews();
    wireRows();
  }

  window.bpOpenAdminTicket = function (tid, subject) {
    selectedTicketId = String(tid || "");
    currentContext = "admin";
    const chats = loadChats();
    if (selectedTicketId && (!Array.isArray(chats[selectedTicketId]) || chats[selectedTicketId].length === 0)) {
      chats[selectedTicketId] = [
        {
          from: "user",
          userId: getUserId(),
          text: subject || "Support ticket raised",
          ts: Date.now(),
          time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        }
      ];
      saveChats(chats);
    }

    const drawer = ensureAdminReplyDrawer();
    document.getElementById("bp-adm-tkt-title").textContent = "Ticket #" + selectedTicketId + (subject ? " - " + subject : "");
    renderBubbleList(document.getElementById("bp-adm-tkt-list"), chats[selectedTicketId] || [], "admin");
    drawer.style.display = "flex";
    const inp = document.getElementById("bp-adm-tkt-input");
    if (inp) inp.focus();
  };

  function wireRows() {
    ensureUserChatCard();

    const adminBody = document.getElementById("adminTicketRows");
    if (adminBody) {
      adminBody.querySelectorAll("tr").forEach(function (tr) {
        const cells = tr.querySelectorAll("td");
        if (cells.length < 4) return;
        const tid = (cells[0].textContent || "").trim();
        const subj = (cells[1].textContent || "").trim();
        if (!tid || tid === "No support tickets") return;

        const actCell = cells[3];
        if (!actCell.querySelector(".bp-adm-open-btn")) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "bp-adm-open-btn";
          btn.textContent = "Open";
          btn.style.cssText =
            "margin-right:6px;padding:4px 10px;border-radius:6px;border:1px solid rgba(56,189,248,0.42);background:rgba(14,165,233,0.16);color:#7DD3FC;font-size:12px;font-weight:600;cursor:pointer;";
          btn.addEventListener("click", function (e) {
            e.stopPropagation();
            window.bpOpenAdminTicket(tid, subj);
          });
          if (actCell.textContent.trim() === "-") actCell.textContent = "";
          actCell.insertBefore(btn, actCell.firstChild);
        }
      });
    }

    const userBody = document.getElementById("ticketRows");
    if (userBody) {
      userBody.querySelectorAll("tr").forEach(function (tr, idx) {
        const cells = tr.querySelectorAll("td");
        if (cells.length < 2) return;
        const tid = (cells[0].textContent || "").trim();
        const subj = (cells[1].textContent || "").trim();
        if (!tid || tid === "No support tickets yet") return;
        if (!selectedTicketId && idx === 0) selectedTicketId = tid;
        tr.style.cursor = "pointer";
        if (!tr.dataset.bpUserSelectBound) {
          tr.dataset.bpUserSelectBound = "1";
          tr.addEventListener("click", function () {
            selectedTicketId = tid;
            currentContext = "user";
            const chats = loadChats();
            if (!Array.isArray(chats[tid]) || chats[tid].length === 0) {
              chats[tid] = [
                {
                  from: "user",
                  userId: getUserId(),
                  text: subj || "Support ticket raised",
                  ts: Date.now(),
                  time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                }
              ];
              saveChats(chats);
            }
            renderAllViews();
          });
        }
      });
    }

    renderAllViews();
    syncUnreadBadge();
  }

  document.addEventListener(
    "click",
    function (e) {
      const btn = e.target && e.target.closest ? e.target.closest('[data-act="create_ticket"]') : null;
      if (!btn) return;
      const uid = getUserId();
      const used = count24hUserMsgs(uid);
      if (used >= MAX_24H) {
        e.preventDefault();
        e.stopImmediatePropagation();
        alert("24 hours limit reached: maximum 5 messages allowed per 24 hours.");
        return;
      }

      setTimeout(function () {
        const subjVal = ((document.getElementById("tktSubj") || {}).value || "").trim();
        const msgVal = ((document.getElementById("tktMsg") || {}).value || "").trim();
        const firstTid = document.querySelector("#ticketRows tr td")?.textContent?.trim();
        if (firstTid && firstTid !== "No support tickets yet") {
          const chats = loadChats();
          chats[firstTid] = Array.isArray(chats[firstTid]) ? chats[firstTid] : [];
          chats[firstTid].push({
            from: "user",
            userId: uid,
            text: msgVal || subjVal || "New ticket raised",
            ts: Date.now(),
            time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
          });
          saveChats(chats);
          selectedTicketId = firstTid;
          currentContext = "user";
          notifyUser("Ticket Created", "Ticket #" + firstTid + " created.");
        }
        wireRows();
      }, 120);
    },
    true
  );

  document.addEventListener("DOMContentLoaded", wireRows);
  setInterval(wireRows, 900);
})();
</script>


<script>
(function () {
  if (window.__bpFullSaveablePlatformLoaded) return;
  window.__bpFullSaveablePlatformLoaded = true;

  const SNAPSHOT_KEY = "bharatpips_master_state_v1";
  const DELETED_COMPS_KEY = "bharatpips_deleted_comp_ids_v1";
  const COMP_VALIDITY_KEY = "bharatpips_comp_validity_v1";

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function writeJson(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch (_) {}
  }

  function getDeletedCompIds() {
    const arr = readJson(DELETED_COMPS_KEY, []);
    return Array.isArray(arr) ? arr.map(String) : [];
  }

  function addDeletedCompId(id) {
    const set = new Set(getDeletedCompIds());
    set.add(String(id));
    writeJson(DELETED_COMPS_KEY, Array.from(set));
  }

  function getValidityMap() {
    const obj = readJson(COMP_VALIDITY_KEY, {});
    return obj && typeof obj === "object" ? obj : {};
  }

  function setCompValidity(compId, hours) {
    const map = getValidityMap();
    const h = Math.max(1, Number(hours || 24));
    map[String(compId)] = {
      hours: h,
      expiresAt: Date.now() + h * 60 * 60 * 1000
    };
    writeJson(COMP_VALIDITY_KEY, map);
  }

  function syncServerState(st) {
    try {
      if (!st || typeof st !== "object") return;
      writeJson(SNAPSHOT_KEY, {
        savedAt: Date.now(),
        state: st,
        deskChats: readJson("bharatpips_desk_chats_v2", {}),
        deletedComps: getDeletedCompIds(),
        compValidity: getValidityMap()
      });
      fetch("/api/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: st })
      }).catch(function () {});
    } catch (_) {}
  }

  function hydrateSavedSnapshot() {
    try {
      const snap = readJson(SNAPSHOT_KEY, null);
      if (!snap || !snap.state || typeof snap.state !== "object") return;
      const st = window.currentState || window.__BP_STATE__;
      if (st && typeof st === "object") {
        if (!Array.isArray(st.tickets) || st.tickets.length === 0) {
          if (Array.isArray(snap.state.tickets) && snap.state.tickets.length) {
            st.tickets = snap.state.tickets;
          }
        }
        if (snap.state.kyc && (!st.kyc || !st.kyc.submitted)) {
          st.kyc = snap.state.kyc;
        }
        if (typeof snap.state.bpBalance === "number" && (!st.bpBalance || st.bpBalance === 0)) {
          st.bpBalance = snap.state.bpBalance;
        }
        if (Array.isArray(snap.state.competitions) && snap.state.competitions.length) {
          const deleted = new Set(getDeletedCompIds());
          const existingIds = new Set((st.competitions || []).map(function (c) { return String(c.id); }));
          snap.state.competitions.forEach(function (c) {
            if (c && !deleted.has(String(c.id)) && !existingIds.has(String(c.id))) {
              st.competitions.push(c);
            }
          });
        }
      }
    } catch (_) {}
  }

  function routeAccountOutcome() {
    try {
      const st = window.currentState || window.__BP_STATE__;
      if (!st) return;
      const status = String(
        st.tradingAccount?.status ||
          st.tradingAccount?.state ||
          st.accountStatus ||

      ).toLowerCase();

      if (status === "breached" || status === "breach") {
        const breachNav = document.querySelector('[data-nav*="breach"], [id*="breach"]');
        if (breachNav && breachNav.click) breachNav.click();
      } else if (status === "passed" || status === "pass") {
        const passNav = document.querySelector('[data-nav*="pass"], [id*="pass"]');
        if (passNav && passNav.click) passNav.click();
      }
    } catch (_) {}
  }

  function formatRemaining(ms) {
    if (ms <= 0) return "Expired";
    const totalMins = Math.floor(ms / 60000);
    const hrs = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    if (hrs >= 24) {
      const days = Math.floor(hrs / 24);
      const remHrs = hrs % 24;
      return days + "d " + remHrs + "h left";
    }
    return hrs + "h " + mins + "m left";
  }

  function enhanceCompetitionsAndAdmin() {
    const deleted = new Set(getDeletedCompIds());
    const validityMap = getValidityMap();
    const st = window.currentState || window.__BP_STATE__;

    // Filter out only competitions explicitly deleted by admin
    if (st && Array.isArray(st.competitions)) {
      const beforeLen = st.competitions.length;
      st.competitions = st.competitions.filter(function (c) {
        return c && !deleted.has(String(c.id));
      });
      if (st.competitions.length !== beforeLen) {
        syncServerState(st);
      }
    }

    // Add Validity Hours input + Delete persistence in admin competition tables
    document.querySelectorAll("table").forEach(function (tbl) {
      const headersText = (tbl.innerText || "").toLowerCase();
      if (!headersText.includes("competition") && !headersText.includes("capital")) return;

      tbl.querySelectorAll("tr").forEach(function (tr) {
        const tds = tr.querySelectorAll("td");
        if (!tds.length) return;
        const rowId = (tds[0].textContent || "").trim() || ("comp_" + tr.rowIndex);
        const lastTd = tds[tds.length - 1];

        if (!lastTd.querySelector(".bp-validity-input")) {
          const inp = document.createElement("input");
          inp.type = "number";
          inp.min = "1";
          inp.max = "720";
          inp.placeholder = "Hrs";
          inp.title = "Set competition validity in hours";
          inp.className = "bp-validity-input";
          inp.value = validityMap[rowId]?.hours ? String(validityMap[rowId].hours) : "72";
          inp.style.cssText =
            "width:56px;padding:3px 6px;margin-right:6px;border-radius:6px;border:1px solid rgba(148,163,184,0.3);background:#0F172A;color:#F8FAFC;font-size:11px;";

          const setBtn = document.createElement("button");
          setBtn.type = "button";
          setBtn.textContent = "Set Validity";
          setBtn.style.cssText =
            "padding:3px 8px;margin-right:6px;border-radius:6px;border:1px solid rgba(56,189,248,0.4);background:rgba(14,165,233,0.16);color:#7DD3FC;font-size:11px;font-weight:600;cursor:pointer;";
          setBtn.addEventListener("click", function (e) {
            e.stopPropagation();
            setCompValidity(rowId, Number(inp.value || 72));
            syncServerState(window.currentState || window.__BP_STATE__);
            alert("Competition validity set for " + (Number(inp.value || 72)) + " hours.");
          });

          lastTd.insertBefore(inp, lastTd.firstChild);
          lastTd.insertBefore(setBtn, inp.nextSibling);
        }
      });
    });

    // Show live validity / expiry badge on user competition cards
    const compSection = document.getElementById("view-competitions") || document.body;
    const validEntries = Object.entries(validityMap);
    if (validEntries.length && compSection) {
      validEntries.forEach(function (pair) {
        const cid = pair[0];
        const info = pair[1];
        if (!info || !info.expiresAt) return;
        const badgeId = "bp-comp-expiry-" + cid;
        let badge = document.getElementById(badgeId);
        if (!badge) {
          const target = compSection.querySelector(".card .card-head") || compSection.querySelector(".card-head");
          if (target) {
            badge = document.createElement("span");
            badge.id = badgeId;
            badge.className = "badge";
            badge.style.cssText =
              "background:#111827;color:#34D399;border:1px solid rgba(52,211,153,0.35);font-size:11px;font-weight:600;";
            target.appendChild(badge);
          }
        }
        if (badge) {
          const remMs = Number(info.expiresAt) - Date.now();
          badge.textContent = "Validity: " + formatRemaining(remMs);
          if (remMs <= 0) {
            badge.style.color = "#FCA5A5";
            badge.style.borderColor = "rgba(248,113,113,0.4)";
          }
        }
      });
    }
  }

  // Track explicit admin delete clicks so deleted competitions stay deleted until admin re-adds
  document.addEventListener("click", function (e) {
    const target = e.target && e.target.closest ? e.target.closest("button") : null;
    if (!target) return;
    const label = (target.textContent || "").trim().toLowerCase();
    const act = (target.getAttribute("data-act") || "").toLowerCase();
    const id = target.getAttribute("data-id") || "";
    if (act.includes("delete") || label === "delete" || label === "remove") {
      if (id) addDeletedCompId(id);
      setTimeout(function () {
        syncServerState(window.currentState || window.__BP_STATE__);
      }, 150);
    }
  });

  // Periodic state snapshot save so nothing is lost on refresh/relogin
  setInterval(function () {
    const st = window.currentState || window.__BP_STATE__;
    if (st) {
      writeJson(SNAPSHOT_KEY, {
        savedAt: Date.now(),
        state: st,
        deskChats: readJson("bharatpips_desk_chats_v2", {}),
        deletedComps: getDeletedCompIds(),
        compValidity: getValidityMap()
      });
    }
    enhanceCompetitionsAndAdmin();
  }, 1500);

  document.addEventListener("DOMContentLoaded", function () {
    hydrateSavedSnapshot();
    routeAccountOutcome();
    enhanceCompetitionsAndAdmin();
  });
})();
</script>


<script>
(function () {
  if (window.__bpPermanentPlayerRegistryLoaded) return;
  window.__bpPermanentPlayerRegistryLoaded = true;

  const REG_KEY = "bharatpips_permanent_players_v1";

  function readReg() {
    try {
      const raw = localStorage.getItem(REG_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }

  function writeReg(arr) {
    try {
      localStorage.setItem(REG_KEY, JSON.stringify(arr));
      const st = window.currentState || window.__BP_STATE__;
      if (st && typeof st === "object") {
        st.registeredPlayers = arr;
        st.totalPlayersCount = arr.length;
      }
    } catch (_) {}
  }

  function normalizeId(rawId, email) {
    const clean = String(rawId || "").trim();
    if (clean) return clean;
    const em = String(email || "").trim().toLowerCase();
    if (em) return "USR_" + em.replace(/[^a-z0-9]/g, "").slice(0, 10).toUpperCase();
    return "BP001";
  }

  function upsertPlayer(record, isOnline) {
    if (!record || typeof record !== "object") return;
    const email = String(record.email || "").trim().toLowerCase();
    const id = normalizeId(record.id || record.userId || record.profileId, email);
    const name = String(record.name || record.fullName || (email ? email.split("@")[0] : "Player")).trim();
    const phone = String(record.phone || record.mobile || "").trim();

    const list = readReg();
    const idx = list.findIndex(function (p) {
      return (
        String(p.id).toLowerCase() === id.toLowerCase() ||
        (email && String(p.email || "").toLowerCase() === email)
      );
    });

    const existing = idx >= 0 ? list[idx] : {};
    const merged = {
      id: existing.id || id,
      name: name || existing.name || "Player",
      email: email || existing.email || "",
      phone: phone || existing.phone || "",
      bpBalance:
        typeof record.bpBalance === "number"
          ? record.bpBalance
          : typeof existing.bpBalance === "number"
          ? existing.bpBalance
          : 0,
      kycStatus: record.kycStatus || existing.kycStatus || "pending",
      online: typeof isOnline === "boolean" ? isOnline : Boolean(existing.online),
      createdAt: existing.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    if (idx >= 0) {
      list[idx] = merged;
    } else {
      list.push(merged);
    }

    writeReg(list);
    return merged;
  }

  function syncCurrentSessionPlayer() {
    try {
      const st = window.currentState || window.__BP_STATE__;
      if (!st) return;
      const u = st.user && typeof st.user === "object" ? st.user : st;
      if (u && (u.email || u.id || u.userId || u.name)) {
        upsertPlayer(
          {
            id: u.id || u.userId || st.userId || "BP001",
            name: u.name || st.userName || "Player",
            email: u.email || st.userEmail || "",
            phone: u.phone || "",
            bpBalance: typeof st.bpBalance === "number" ? st.bpBalance : u.bpBalance,
            kycStatus: st.kyc?.status || u.kycStatus || "pending"
          },
          true
        );
      }

      if (Array.isArray(st.registeredPlayers)) {
        st.registeredPlayers.forEach(function (p) {
          if (p) upsertPlayer(p, Boolean(p.online));
        });
      }
    } catch (_) {}
  }

  function renderPermanentPlayerDirectory() {
    const reg = readReg();
    const st = window.currentState || window.__BP_STATE__;
    if (st && typeof st === "object") {
      st.registeredPlayers = reg;
    }

    // Update any element showing player count/stat if it matches player/user label
    document.querySelectorAll("[data-stat], .stat-value, .kpi-value, td, span, div").forEach(function (el) {
      if (el.children && el.children.length > 0) return;
      const txt = (el.textContent || "").trim();
      if (/^Totals+(Players|Users)$/i.test(txt) && el.nextElementSibling) {
        el.nextElementSibling.textContent = String(reg.length);
      }
    });

    // Attach persistent search filter on player/user search inputs without wiping registry
    document.querySelectorAll('input[type="search"], input[placeholder*="Search" i], input[placeholder*="player" i], input[placeholder*="user" i]').forEach(function (inp) {
      if (inp.dataset.bpPermSearchBound) return;
      inp.dataset.bpPermSearchBound = "1";
      inp.addEventListener("input", function () {
        const q = (inp.value || "").trim().toLowerCase();
        const matches = !q
          ? reg
          : reg.filter(function (p) {
              return (
                String(p.id || "").toLowerCase().includes(q) ||
                String(p.name || "").toLowerCase().includes(q) ||
                String(p.email || "").toLowerCase().includes(q) ||
                String(p.phone || "").toLowerCase().includes(q)
              );
            });
        window.__BP_FILTERED_PLAYERS__ = matches;
      });
    });
  }

  // Intercept registration / login form submits or API calls to permanently store player
  document.addEventListener("submit", function (e) {
    const form = e.target;
    if (!form || !form.querySelectorAll) return;
    const inputs = Array.from(form.querySelectorAll("input"));
    const emailInp = inputs.find(function (i) {
      return i.type === "email" || /email/i.test(i.name || i.id || i.placeholder || "");
    });
    const nameInp = inputs.find(function (i) {
      return /name/i.test(i.name || i.id || i.placeholder || "");
    });
    const phoneInp = inputs.find(function (i) {
      return i.type === "tel" || /phone|mobile/i.test(i.name || i.id || i.placeholder || "");
    });

    if (emailInp || nameInp) {
      upsertPlayer(
        {
          id: emailInp && emailInp.value ? "USR_" + emailInp.value.trim().toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10).toUpperCase() : undefined,
          name: nameInp ? nameInp.value : "",
          email: emailInp ? emailInp.value : "",
          phone: phoneInp ? phoneInp.value : ""
        },
        true
      );
      setTimeout(renderPermanentPlayerDirectory, 150);
    }
  });

  // Mark offline on unload without deleting player from permanent registry
  window.addEventListener("beforeunload", function () {
    const st = window.currentState || window.__BP_STATE__;
    const u = st?.user || st;
    if (u && (u.email || u.id || u.userId)) {
      upsertPlayer(
        {
          id: u.id || u.userId || st.userId || "BP001",
          name: u.name || st.userName || "Player",
          email: u.email || st.userEmail || "",
          phone: u.phone || ""
        },
        false
      );
    }
  });

  document.addEventListener("DOMContentLoaded", function () {
    syncCurrentSessionPlayer();
    renderPermanentPlayerDirectory();
  });

  setInterval(function () {
    syncCurrentSessionPlayer();
    renderPermanentPlayerDirectory();
  }, 1200);
})();
</script>


<script>
(function () {
  if (window.__bpKycLockAndAdminLookupLoaded) return;
  window.__bpKycLockAndAdminLookupLoaded = true;

  const REG_KEY = "bharatpips_permanent_players_v1";
  const KYC_KEY = "bharatpips_kyc_records_v1";
  const LOCKED_EMAILS_KEY = "bharatpips_locked_emails_v1";

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function writeJson(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch (_) {}
  }

  function norm(v) {
    return String(v || "").trim().toLowerCase();
  }

  function normIdNum(v) {
    return String(v || "").replace(/[^a-z0-9]/gi, "").trim().toUpperCase();
  }

  function getPlayers() {
    const arr = readJson(REG_KEY, []);
    return Array.isArray(arr) ? arr : [];
  }

  function savePlayers(arr) {
    writeJson(REG_KEY, arr);
    const st = window.currentState || window.__BP_STATE__;
    if (st && typeof st === "object") {
      st.registeredPlayers = arr;
    }
  }

  function getKycMap() {
    const obj = readJson(KYC_KEY, {});
    return obj && typeof obj === "object" ? obj : {};
  }

  function saveKycMap(obj) {
    writeJson(KYC_KEY, obj);
    const st = window.currentState || window.__BP_STATE__;
    if (st && typeof st === "object") {
      st.kycRecords = obj;
    }
  }

  function getLockedEmails() {
    const arr = readJson(LOCKED_EMAILS_KEY, []);
    return Array.isArray(arr) ? arr.map(norm) : [];
  }

  function lockEmail(email) {
    const e = norm(email);
    if (!e) return;
    const set = new Set(getLockedEmails());
    set.add(e);
    writeJson(LOCKED_EMAILS_KEY, Array.from(set));
  }

  function checkDuplicateRegistration(candidate) {
    const players = getPlayers();
    const kycMap = getKycMap();
    const email = norm(candidate.email);
    const pan = normIdNum(candidate.pan);
    const docNum = normIdNum(candidate.idNumber);
    const allowUserId = String(candidate.userId || "").trim();

    for (const p of players) {
      if (allowUserId && String(p.id) === allowUserId) continue;
      if (email && norm(p.email) === email) {
        return "Ek email se do account nahi ban sakte. Yeh email pehle se registered hai.";
      }
      if (pan && normIdNum(p.pan) === pan) {
        return "Same PAN number se dobara registration allow nahi hai.";
      }
      if (docNum && normIdNum(p.idNumber) === docNum) {
        return "Same ID number se dobara registration allow nahi hai.";
      }
    }

    for (const k of Object.values(kycMap)) {
      if (!k || typeof k !== "object") continue;
      if (allowUserId && String(k.userId || "") === allowUserId) continue;
      if (pan && normIdNum(k.pan) === pan) {
        return "Same PAN number pehle se kisi aur KYC mein registered hai.";
      }
      if (docNum && normIdNum(k.idNumber) === docNum) {
        return "Same ID number pehle se kisi aur KYC mein registered hai.";
      }
    }

    return null;
  }

  window.BP_KYC_ADMIN = {
    getAllPlayers: getPlayers,
    getAllKyc: getKycMap,
    lookupPlayer: function (query) {
      const q = norm(query);
      if (!q) return null;
      const qClean = normIdNum(query);
      const players = getPlayers();
      const kycMap = getKycMap();

      const found = players.find(function (p) {
        return (
          norm(p.id) === q ||
          norm(p.email) === q ||
          normIdNum(p.id) === qClean
        );
      });

      const kycEntry =
        kycMap[q] ||
        Object.values(kycMap).find(function (k) {
          return (
            norm(k.userId) === q ||
            norm(k.email) === q ||
            (found && norm(k.userId) === norm(found.id))
          );
        }) ||
        null;

      if (!found && !kycEntry) return null;
      return {
        player: found || null,
        kyc: kycEntry
      };
    },
    setKycVerification: function (userIdOrEmail, verified) {
      const key = norm(userIdOrEmail);
      const kycMap = getKycMap();
      const players = getPlayers();

      Object.keys(kycMap).forEach(function (k) {
        const rec = kycMap[k];
        if (!rec) return;
        if (norm(rec.userId) === key || norm(rec.email) === key || norm(k) === key) {
          rec.verified = Boolean(verified);
          rec.locked = Boolean(verified);
          rec.status = verified ? "verified" : "pending";
          rec.updatedAt = new Date().toISOString();
          if (verified && rec.email) lockEmail(rec.email);
        }
      });

      players.forEach(function (p) {
        if (norm(p.id) === key || norm(p.email) === key) {
          p.kycStatus = verified ? "verified" : "pending";
          p.kycLocked = Boolean(verified);
          if (verified && p.email) lockEmail(p.email);
        }
      });

      saveKycMap(kycMap);
      savePlayers(players);
      renderKycAndAdminHelper();
    }
  };

  function ensureAdminLookupPanel() {
    if (document.getElementById("bp-admin-player-lookup-box")) return;
    const adminSec = document.getElementById("view-admin") || document.querySelector('[id*="admin"]');
    if (!adminSec) return;

    const box = document.createElement("div");
    box.id = "bp-admin-player-lookup-box";
    box.className = "galaxy-card";
    box.style.cssText = "margin-top:16px;padding:14px;border-radius:12px;";
    box.innerHTML = [
      '<div class="card-head" style="margin-bottom:10px;">',
      '  <h3 class="card-title" style="margin:0;font-size:15px;">Player Lookup & Full KYC Details (By User ID / Email)</h3>',
      '  <span class="badge">ADMIN</span>',
      '</div>',
      '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;">',
      '  <input id="bp-adm-lookup-input" type="text" placeholder="Enter User ID or Email..." style="flex:1;min-width:200px;padding:8px 11px;border-radius:8px;border:1px solid rgba(148,163,184,0.25);background:#0F172A;color:#F8FAFC;font-size:13px;" />',
      '  <button type="button" id="bp-adm-lookup-btn" class="act-btn primary">Search Player</button>',
      '  <button type="button" id="bp-adm-verify-btn" class="act-btn" style="border:1px solid rgba(16,185,129,0.45);color:#6EE7B7;">Verify & Lock KYC</button>',
      '</div>',
      '<div id="bp-adm-lookup-result" style="padding:10px 12px;border-radius:8px;background:#0B1120;border:1px solid rgba(148,163,184,0.16);font-size:12px;color:#E2E8F0;white-space:pre-wrap;">Enter User ID or Email to view full player & KYC data.</div>'
    ].join("");

    adminSec.appendChild(box);

    document.getElementById("bp-adm-lookup-btn").addEventListener("click", function () {
      const q = (document.getElementById("bp-adm-lookup-input").value || "").trim();
      const resBox = document.getElementById("bp-adm-lookup-result");
      const out = window.BP_KYC_ADMIN.lookupPlayer(q);
      if (!out) {
        resBox.textContent = "No player/KYC record found for: " + q;
        return;
      }
      resBox.textContent = JSON.stringify(out, null, 2);
    });

    document.getElementById("bp-adm-verify-btn").addEventListener("click", function () {
      const q = (document.getElementById("bp-adm-lookup-input").value || "").trim();
      const resBox = document.getElementById("bp-adm-lookup-result");
      if (!q) return;
      window.BP_KYC_ADMIN.setKycVerification(q, true);
      const out = window.BP_KYC_ADMIN.lookupPlayer(q);
      resBox.textContent = "KYC Verified & Email/KYC Locked:\n" + JSON.stringify(out, null, 2);
    });
  }

  function renderKycAndAdminHelper() {
    ensureAdminLookupPanel();
    const kycSec = document.getElementById("view-auth");
    const kycMap = getKycMap();
    const lockedEmails = getLockedEmails();
    const st = window.currentState || window.__BP_STATE__;
    const currentEmail = norm(st?.user?.email || st?.userEmail || "");
    const currentId = String(st?.user?.id || st?.userId || "BP001");

    const record =
      kycMap[currentId] ||
      kycMap[currentEmail] ||
      Object.values(kycMap).find(function (k) {
        return norm(k.userId) === norm(currentId) || (currentEmail && norm(k.email) === currentEmail);
      }) ||
      null;

    const isVerifiedAndLocked = Boolean(
      (record && (record.verified || record.locked || norm(record.status) === "verified")) ||
        (currentEmail && lockedEmails.includes(currentEmail))
    );

    if (kycSec) {
      let statusBanner = document.getElementById("bp-kyc-lock-status");
      if (!statusBanner) {
        statusBanner = document.createElement("div");
        statusBanner.id = "bp-kyc-lock-status";
        statusBanner.style.cssText =
          "margin-bottom:10px;padding:8px 12px;border-radius:8px;font-size:12px;font-weight:600;background:#111827;border:1px solid rgba(148,163,184,0.22);color:#E2E8F0;";
        kycSec.insertBefore(statusBanner, kycSec.firstChild);
      }

      if (isVerifiedAndLocked) {
        statusBanner.textContent = "KYC Verified & Email Locked: Details are permanently saved and cannot be edited.";
        statusBanner.style.color = "#6EE7B7";
        kycSec.querySelectorAll("input, select, textarea").forEach(function (el) {
          el.disabled = true;
        });
      } else if (record) {
        statusBanner.textContent = "KYC Saved (Pending Admin Verification): You can edit until admin confirms verification.";
        statusBanner.style.color = "#FCD34D";
      } else {
        statusBanner.textContent = "Fill KYC details once to save. Editable until admin verifies.";
        statusBanner.style.color = "#CBD5E1";
      }
    }
  }

  // Save KYC submissions and block duplicate PAN/ID/email
  document.addEventListener(
    "submit",
    function (e) {
      const form = e.target;
      if (!form || !form.querySelectorAll) return;
      const fields = Array.from(form.querySelectorAll("input, select, textarea"));
      const emailEl = fields.find(function (f) { return f.type === "email" || /email/i.test(f.name || f.id || f.placeholder || ""); });
      const panEl = fields.find(function (f) { return /pan/i.test(f.name || f.id || f.placeholder || ""); });
      const idEl = fields.find(function (f) { return /aadhaar|aadhar|id\s*no|document|kyc/i.test(f.name || f.id || f.placeholder || ""); });
      const nameEl = fields.find(function (f) { return /name/i.test(f.name || f.id || f.placeholder || ""); });

      const emailVal = emailEl ? (emailEl.value || "").trim() : "";
      const panVal = panEl ? (panEl.value || "").trim() : "";
      const idVal = idEl ? (idEl.value || "").trim() : "";
      const nameVal = nameEl ? (nameEl.value || "").trim() : "";

      const lockedEmails = getLockedEmails();
      if (emailVal && lockedEmails.includes(norm(emailVal))) {
        e.preventDefault();
        e.stopImmediatePropagation();
        alert("Yeh email verified account se lock hai, isko badla ya dobara register nahi kiya ja sakta.");
        return;
      }

      const dupReason = checkDuplicateRegistration({
        email: emailVal,
        pan: panVal,
        idNumber: idVal
      });

      if (dupReason && (panVal || idVal || form.closest("#view-auth"))) {
        e.preventDefault();
        e.stopImmediatePropagation();
        alert(dupReason);
        return;
      }

      if (panVal || idVal || form.closest("#view-auth")) {
        const st = window.currentState || window.__BP_STATE__;
        const uid = String(st?.user?.id || st?.userId || "BP001");
        const kycMap = getKycMap();
        const existing = kycMap[uid] || {};
        if (existing.verified || existing.locked) {
          e.preventDefault();
          e.stopImmediatePropagation();
          alert("KYC already verified and locked by admin.");
          return;
        }
        kycMap[uid] = {
          userId: uid,
          name: nameVal || existing.name || "",
          email: emailVal || existing.email || "",
          pan: panVal || existing.pan || "",
          idNumber: idVal || existing.idNumber || "",
          status: "pending",
          verified: false,
          locked: false,
          updatedAt: new Date().toISOString()
        };
        saveKycMap(kycMap);

        const players = getPlayers();
        const pIdx = players.findIndex(function (p) { return String(p.id) === uid; });
        if (pIdx >= 0) {
          players[pIdx].pan = panVal || players[pIdx].pan;
          players[pIdx].idNumber = idVal || players[pIdx].idNumber;
          players[pIdx].kycStatus = "pending";
          savePlayers(players);
        }
        setTimeout(renderKycAndAdminHelper, 100);
      }
    },
    true
  );

  document.addEventListener("DOMContentLoaded", renderKycAndAdminHelper);
  setInterval(renderKycAndAdminHelper, 1200);
})();
</script>


<script>
(function () {
  if (window.__bpStrictCompAndTradeCleanupLoaded) return;
  window.__bpStrictCompAndTradeCleanupLoaded = true;

  const DELETED_KEY = "bharatpips_deleted_comp_ids_v1";
  const VALIDITY_KEY = "bharatpips_comp_validity_v1";
  const SNAP_KEY = "bharatpips_master_state_v1";

  function readJson(k, fb) {
    try {
      const r = localStorage.getItem(k);
      return r ? JSON.parse(r) : fb;
    } catch (_) {
      return fb;
    }
  }

  function writeJson(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch (_) {}
  }

  function getDeletedIds() {
    const arr = readJson(DELETED_KEY, []);
    return Array.isArray(arr) ? arr.map(String) : [];
  }

  function markDeleted(id) {
    if (!id) return;
    const s = new Set(getDeletedIds());
    s.add(String(id));
    writeJson(DELETED_KEY, Array.from(s));
  }

  function cleanWrongTradeHistoryControls() {
    // Remove any accidental .bp-validity-input or Set Validity button inside trade history or non-admin-comp rows
    document.querySelectorAll(".bp-validity-input").forEach(function (inp) {
      const tr = inp.closest("tr");
      const table = inp.closest("table");
      const ctxText = ((table && table.innerText) || "") + " " + ((tr && tr.innerText) || "");
      const isTradeTable = /trade history|live p&l|sides+qtys+entry/i.test(ctxText);
      const isEmptyTradeRow = /buys*&s*activates*as*competitions*account/i.test((tr && tr.innerText) || "");
      if (isTradeTable || isEmptyTradeRow) {
        const nextBtn = inp.nextElementSibling;
        if (nextBtn && /set validity/i.test(nextBtn.textContent || "")) {
          nextBtn.remove();
        }
        inp.remove();
      }
    });

    document.querySelectorAll("button").forEach(function (btn) {
      if ((btn.textContent || "").trim() === "Set Validity") {
        const tr = btn.closest("tr");
        const table = btn.closest("table");
        const ctxText = ((table && table.innerText) || "") + " " + ((tr && tr.innerText) || "");
        if (/trade history|live p&l|buys*&s*activate/i.test(ctxText)) {
          btn.remove();
        }
      }
    });
  }

  function applyPublishedAndDeletedState() {
    const deletedSet = new Set(getDeletedIds());
    const st = window.currentState || window.__BP_STATE__;
    if (st && Array.isArray(st.competitions)) {
      st.competitions = st.competitions
        .filter(function (c) {
          return c && !deletedSet.has(String(c.id));
        })
        .map(function (c) {
          c.published = true;
          c.isPublished = true;
          c.status = c.status || "live";
          return c;
        });

      const snap = readJson(SNAP_KEY, null);
      if (snap && snap.state && Array.isArray(snap.state.competitions)) {
        snap.state.competitions = snap.state.competitions.filter(function (c) {
          return c && !deletedSet.has(String(c.id));
        });
        snap.deletedComps = Array.from(deletedSet);
        writeJson(SNAP_KEY, snap);
      }
    }

    // Also remove deleted competition rows directly from DOM if still rendered
    deletedSet.forEach(function (delId) {
      document.querySelectorAll("tr, .comp-card, [data-id]").forEach(function (el) {
        const attrId = el.getAttribute("data-id") || "";
        const txt = (el.textContent || "");
        if ((attrId && attrId === delId) || txt.includes(delId)) {
          if (el.tagName === "TR" && !/trade history/i.test((el.closest("table")?.innerText || ""))) {
            el.remove();
          }
        }
      });
    });
  }

  // Intercept admin Delete button clicks reliably
  document.addEventListener(
    "click",
    function (e) {
      const btn = e.target && e.target.closest ? e.target.closest("button") : null;
      if (!btn) return;
      const label = (btn.textContent || "").trim().toLowerCase();
      const act = (btn.getAttribute("data-act") || "").toLowerCase();

      if (label === "delete" || act.includes("delete")) {
        const tr = btn.closest("tr");
        const rowId =
          btn.getAttribute("data-id") ||
          (tr && tr.getAttribute("data-id")) ||
          (tr && tr.cells && tr.cells[0] ? (tr.cells[0].textContent || "").trim() : "") ||
          "";
        const rowName = tr && tr.cells && tr.cells[0] ? (tr.cells[0].textContent || "").trim() : "";

        if (rowId) markDeleted(rowId);

        const st = window.currentState || window.__BP_STATE__;
        if (st && Array.isArray(st.competitions)) {
          st.competitions = st.competitions.filter(function (c) {
            if (!c) return false;
            const matchesId = rowId && String(c.id) === String(rowId);
            const matchesName = rowName && String(c.name || c.title || "").trim() === rowName;
            return !(matchesId || matchesName);
          });
          if (typeof window.persistState === "function") {
            window.persistState();
          }
          fetch("/api/state", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ state: st })
          }).catch(function () {});
          if (typeof window.render === "function") {
            window.render(st);
          }
        }

        if (tr) tr.remove();
        setTimeout(applyPublishedAndDeletedState, 80);
      }
    },
    true
  );

  // Also ensure clicking Buy Competition always marks competition published before/during join
  document.addEventListener(
    "click",
    function (e) {
      const btn = e.target && e.target.closest ? e.target.closest('[data-act="join_published_comp"]') : null;
      if (!btn) return;
      const compId = btn.getAttribute("data-id") || "";
      const st = window.currentState || window.__BP_STATE__;
      if (st && Array.isArray(st.competitions)) {
        st.competitions.forEach(function (c) {
          if (!c) return;
          if (!compId || String(c.id) === String(compId)) {
            c.published = true;
            c.isPublished = true;
          }
        });
      }
    },
    true
  );

  setInterval(function () {
    cleanWrongTradeHistoryControls();
    applyPublishedAndDeletedState();
  }, 500);

  document.addEventListener("DOMContentLoaded", function () {
    cleanWrongTradeHistoryControls();
    applyPublishedAndDeletedState();
  });
})();
</script>


<script>
(function () {
  if (window.__bpCleanVerifiedKycEditLoaded) return;
  window.__bpCleanVerifiedKycEditLoaded = true;

  let isEditingVerifiedKyc = false;

  function isKycVerifiedNow() {
    const kycSec = document.getElementById("view-auth");
    const txt = ((kycSec && kycSec.innerText) || "") + " " + ((document.body && document.body.innerText) || "");
    const hasVerifiedStatus = /KYC\s*STATUS\s*[:\s]*VERIFIED/i.test(txt);
    const hasVerifiedBadge = Array.from(document.querySelectorAll("span, div, button, h2, h3")).some(function (el) {
      if (el.children && el.children.length > 0) return false;
      return /^VERIFIED$/i.test((el.textContent || "").trim());
    });
    return hasVerifiedStatus || hasVerifiedBadge;
  }

  function applyVerifiedKycCleanView() {
    const kycSec = document.getElementById("view-auth");
    if (!kycSec) return;

    const verified = isKycVerifiedNow();
    if (!verified) {
      isEditingVerifiedKyc = false;
      const editBtn = document.getElementById("bp-kyc-top-edit-btn");
      if (editBtn) editBtn.style.display = "none";
      return;
    }

    // Find the left form card (Step 1 / Step 2 form) inside #view-auth
    const cards = Array.from(kycSec.querySelectorAll(".card, .galaxy-card"));
    let formCard = null;
    let summaryCard = null;

    cards.forEach(function (c) {
      const t = c.innerText || "";
      if (/Account Locks*&s*KYC Summary/i.test(t)) {
        summaryCard = c;
      } else if (/Step 1:|Step 2:|Submit KYC Details/i.test(t)) {
        formCard = c;
      }
    });

    // Add clean Edit button on top right of #view-auth / summaryCard header
    const headerTarget =
      (summaryCard && summaryCard.querySelector(".card-head")) ||
      kycSec.querySelector(".card-head") ||
      summaryCard ||
      kycSec;

    let editBtn = document.getElementById("bp-kyc-top-edit-btn");
    if (!editBtn && headerTarget) {
      editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.id = "bp-kyc-top-edit-btn";
      editBtn.textContent = "Edit";
      editBtn.style.cssText =
        "padding:6px 12px;border-radius:8px;border:1px solid rgba(56,189,248,0.45);background:rgba(14,165,233,0.16);color:#7DD3FC;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;";
      editBtn.addEventListener("click", function () {
        isEditingVerifiedKyc = !isEditingVerifiedKyc;
        applyVerifiedKycCleanView();
      });
      headerTarget.appendChild(editBtn);
    }

    if (editBtn) {
      editBtn.style.display = "inline-flex";
      editBtn.textContent = isEditingVerifiedKyc ? "Done Editing" : "Edit";
    }

    if (formCard) {
      if (isEditingVerifiedKyc) {
        formCard.style.display = "";
        formCard.querySelectorAll("input, select, textarea, button").forEach(function (el) {
          el.disabled = false;
        });
      } else {
        formCard.style.display = "none";
      }
    }

    // Remove stray lock banner above form if it looks redundant when verified summary is shown
    const lockBanner = document.getElementById("bp-kyc-lock-status");
    if (lockBanner && !isEditingVerifiedKyc) {
      lockBanner.style.display = "none";
    }
  }

  document.addEventListener("DOMContentLoaded", applyVerifiedKycCleanView);
  setInterval(applyVerifiedKycCleanView, 900);
})();
</script>


<script>
(function () {
  if (window.__bpServerStateHydrateAndSyncLoaded) return;
  window.__bpServerStateHydrateAndSyncLoaded = true;

  const KYC_KEY = "bharatpips_kyc_records_v1";
  const LOCKED_EMAILS_KEY = "bharatpips_locked_emails_v1";
  const REG_KEY = "bharatpips_permanent_players_v1";
  const SNAP_KEY = "bharatpips_master_state_v1";

  function readJson(k, fb) {
    try {
      const r = localStorage.getItem(k);
      return r ? JSON.parse(r) : fb;
    } catch (_) {
      return fb;
    }
  }

  function writeJson(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch (_) {}
  }

  function mergeAndPersistKyc(kycMap, lockedEmails) {
    const curKyc = readJson(KYC_KEY, {});
    const mergedKyc = Object.assign({}, curKyc, kycMap || {});
    writeJson(KYC_KEY, mergedKyc);

    const curLocked = new Set((readJson(LOCKED_EMAILS_KEY, []) || []).map(function (e) {
      return String(e || "").trim().toLowerCase();
    }));
    (lockedEmails || []).forEach(function (e) {
      const clean = String(e || "").trim().toLowerCase();
      if (clean) curLocked.add(clean);
    });
    Object.values(mergedKyc).forEach(function (rec) {
      if (rec && (rec.verified || rec.locked || String(rec.status || "").toLowerCase() === "verified") && rec.email) {
        curLocked.add(String(rec.email).trim().toLowerCase());
      }
    });
    writeJson(LOCKED_EMAILS_KEY, Array.from(curLocked));

    const st = window.currentState || window.__BP_STATE__;
    if (st && typeof st === "object") {
      st.kycRecords = mergedKyc;
      st.lockedEmails = Array.from(curLocked);
      const activeRec =
        mergedKyc[st.userId] ||
        mergedKyc[String(st.user?.email || "").toLowerCase()] ||
        Object.values(mergedKyc)[0];
      if (activeRec && (activeRec.verified || activeRec.locked)) {
        st.kyc = Object.assign({}, st.kyc || {}, activeRec, { status: "verified", verified: true, locked: true });
      }
    }
  }

  function pushFullStateToServer() {
    const st = window.currentState || window.__BP_STATE__;
    const payloadState = Object.assign({}, st || {}, {
      kycRecords: readJson(KYC_KEY, {}),
      lockedEmails: readJson(LOCKED_EMAILS_KEY, []),
      registeredPlayers: readJson(REG_KEY, [])
    });
    writeJson(SNAP_KEY, {
      savedAt: Date.now(),
      state: payloadState
    });
    fetch("/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state: payloadState })
    }).catch(function () {});
  }

  function pullStateFromServer() {
    fetch("/api/state", { method: "GET", cache: "no-store" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        const srv = (data && (data.state || data.data)) || data;
        if (!srv || typeof srv !== "object") return;

        if (srv.kycRecords || srv.lockedEmails) {
          mergeAndPersistKyc(srv.kycRecords || {}, srv.lockedEmails || []);
        }
        if (Array.isArray(srv.registeredPlayers) && srv.registeredPlayers.length) {
          const curPlayers = readJson(REG_KEY, []);
          const byId = new Map();
          curPlayers.forEach(function (p) { if (p && p.id) byId.set(String(p.id), p); });
          srv.registeredPlayers.forEach(function (p) { if (p && p.id) byId.set(String(p.id), Object.assign({}, byId.get(String(p.id)) || {}, p)); });
          writeJson(REG_KEY, Array.from(byId.values()));
        }

        const st = window.currentState || window.__BP_STATE__;
        if (st && typeof st === "object") {
          if (srv.kyc && (srv.kyc.verified || srv.kyc.locked || String(srv.kyc.status || "").toLowerCase() === "verified")) {
            st.kyc = Object.assign({}, srv.kyc, st.kyc || {});
            st.kyc.status = "verified";
            st.kyc.verified = true;
            st.kyc.locked = true;
          }
          if (typeof window.render === "function") {
            window.render(st);
          }
        }
      })
      .catch(function () {});
  }

  document.addEventListener("click", function (e) {
    const btn = e.target && e.target.closest ? e.target.closest("button") : null;
    if (!btn) return;
    const txt = (btn.textContent || "").trim().toLowerCase();
    if (txt.includes("verify") || txt.includes("submit kyc") || txt.includes("save")) {
      setTimeout(function () {
        mergeAndPersistKyc(readJson(KYC_KEY, {}), readJson(LOCKED_EMAILS_KEY, []));
        pushFullStateToServer();
      }, 150);
    }
  });

  document.addEventListener("DOMContentLoaded", function () {
    mergeAndPersistKyc(readJson(KYC_KEY, {}), readJson(LOCKED_EMAILS_KEY, []));
    pullStateFromServer();
  });

  setInterval(function () {
    const kycMap = readJson(KYC_KEY, {});
    if (Object.keys(kycMap).length > 0) {
      mergeAndPersistKyc(kycMap, readJson(LOCKED_EMAILS_KEY, []));
    }
  }, 2000);
})();
</script>





<script>
(function () {
  if (window.__bpJournalNavFixLoaded) return;
  window.__bpJournalNavFixLoaded = true;

  window.__BP_JOURNAL_ACTIVE__ = false;

  function openJournalScreen() {
    window.__BP_JOURNAL_ACTIVE__ = true;
    const jSec = document.getElementById("view-journal");
    if (!jSec) return;

    document.querySelectorAll(".screen-view, section[id^='view-'], [id^='view-']").forEach(function (v) {
      if (v === jSec) {
        v.style.display = "block";
        v.classList.add("active");
        v.removeAttribute("hidden");
      } else if (v.classList && v.classList.contains("screen-view")) {
        v.style.display = "none";
        v.classList.remove("active");
      }
    });

    document.querySelectorAll(".side-item, [data-nav], button, a").forEach(function (n) {
      if (n.id === "nav-journal" || n.getAttribute("data-nav") === "journal") {
        n.classList.add("active");
      } else if (n.classList && n.classList.contains("side-item")) {
        n.classList.remove("active");
      }
    });
  }

  document.addEventListener(
    "click",
    function (e) {
      const target = e.target && e.target.closest
        ? e.target.closest("#nav-journal, [data-nav='journal']")
        : null;
      if (target) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        openJournalScreen();
        setTimeout(openJournalScreen, 30);
        setTimeout(openJournalScreen, 120);
        return;
      }

      // If user clicks any other menu item, exit Journal lock mode
      const otherNav = e.target && e.target.closest ? e.target.closest(".side-item, [data-nav]") : null;
      if (otherNav && !otherNav.closest("#nav-journal, [data-nav='journal']")) {
        window.__BP_JOURNAL_ACTIVE__ = false;
        const jSec = document.getElementById("view-journal");
        if (jSec) {
          jSec.classList.remove("active");
          jSec.style.display = "none";
        }
      }
    },
    true
  );

  setInterval(function () {
    if (!window.__BP_JOURNAL_ACTIVE__) return;
    const jSec = document.getElementById("view-journal");
    const ovSec = document.getElementById("view-overview");
    if (jSec && jSec.style.display === "none") {
      openJournalScreen();
    }
    if (ovSec && ovSec.classList.contains("active")) {
      ovSec.classList.remove("active");
      ovSec.style.display = "none";
    }
  }, 250);
})();
</script>


<script>
(function () {
  if (window.__bpDetailedJournalLoaded) return;
  window.__bpDetailedJournalLoaded = true;

  const JOURNAL_KEY = "bharatpips_user_journal_v2";
  const LEGACY_KEY = "bharatpips_user_journal_v1";

  function readMap() {
    try {
      const raw = localStorage.getItem(JOURNAL_KEY) || localStorage.getItem(LEGACY_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function writeMap(map) {
    try {
      localStorage.setItem(JOURNAL_KEY, JSON.stringify(map));
      localStorage.setItem(LEGACY_KEY, JSON.stringify(map));
      const st = window.currentState || window.__BP_STATE__;
      if (st && typeof st === "object") {
        st.journalByUser = map;
      }
      fetch("/api/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          state: Object.assign({}, st || {}, { journalByUser: map })
        })
      }).catch(function () {});
    } catch (_) {}
  }

  function getAccountKey() {
    const st = window.currentState || window.__BP_STATE__;
    const raw =
      st?.user?.email ||
      st?.userEmail ||
      st?.user?.id ||
      st?.userId ||
      document.body?.innerText?.match(/ID:\s*([A-Za-z0-9_-]+)/)?.[1] ||
      "BP001";
    return String(raw || "BP001").trim().toLowerCase();
  }

  function buildJournalView() {
    const ticketsNav =
      document.getElementById("nav-tickets") ||
      Array.from(document.querySelectorAll("button, a")).find(function (el) {
        return /tickets\s*&\s*alerts/i.test((el.textContent || "").trim());
      });

    if (ticketsNav && !document.getElementById("nav-journal")) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "nav-journal";
      btn.className = ticketsNav.className || "side-item";
      btn.setAttribute("data-nav", "journal");
      btn.textContent = "Journal";
      ticketsNav.parentNode.insertBefore(btn, ticketsNav);
    }

    const ticketsView = document.getElementById("view-tickets");
    if (document.getElementById("view-journal")) return;

    if (ticketsView) {
      const sec = document.createElement("section");
      sec.id = "view-journal";
      sec.className = "screen-view";
      sec.style.display = "none";
      sec.innerHTML = [
        '<div class="card" style="margin-bottom:16px;">',
        '  <div class="card-head" style="gap:12px;flex-wrap:wrap;">',
        '    <div>',
        '      <h2 class="card-title" style="margin:0;">Journal</h2>',
        '      <div id="bp-jrn-sub" style="font-size:12px;color:#94A3B8;margin-top:3px;">Detailed trade log, risk execution, psychology &amp; post-trade review</div>',
        '    </div>',
        '    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">',
        '      <span id="bp-jrn-summary-pill" class="badge">0 TRADES ? 0% WIN ? +0.00</span>',
        '      <button type="button" id="bp-jrn-export-btn" class="act-btn" style="padding:6px 11px;font-size:12px;">Export JSON</button>',
        '    </div>',
        '  </div>',

        '  <div id="bp-jrn-kpis" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:14px;">',
        '    <div style="padding:10px 12px;border-radius:10px;background:#0B1120;border:1px solid rgba(148,163,184,0.16);">',
        '      <div style="font-size:11px;color:#94A3B8;">Total Trades</div>',
        '      <div id="bp-jrn-kpi-count" style="font-size:17px;font-weight:700;color:#F8FAFC;margin-top:2px;">0</div>',
        '    </div>',
        '    <div style="padding:10px 12px;border-radius:10px;background:#0B1120;border:1px solid rgba(148,163,184,0.16);">',
        '      <div style="font-size:11px;color:#94A3B8;">Win Rate</div>',
        '      <div id="bp-jrn-kpi-winrate" style="font-size:17px;font-weight:700;color:#34D399;margin-top:2px;">0%</div>',
        '    </div>',
        '    <div style="padding:10px 12px;border-radius:10px;background:#0B1120;border:1px solid rgba(148,163,184,0.16);">',
        '      <div style="font-size:11px;color:#94A3B8;">Net P&amp;L</div>',
        '      <div id="bp-jrn-kpi-pnl" style="font-size:17px;font-weight:700;color:#F8FAFC;margin-top:2px;">+0.00</div>',
        '    </div>',
        '    <div style="padding:10px 12px;border-radius:10px;background:#0B1120;border:1px solid rgba(148,163,184,0.16);">',
        '      <div style="font-size:11px;color:#94A3B8;">Rules Followed</div>',
        '      <div id="bp-jrn-kpi-rules" style="font-size:17px;font-weight:700;color:#7DD3FC;margin-top:2px;">100%</div>',
        '    </div>',
        '  </div>',

        '  <div style="padding:14px;border-radius:12px;background:#0B1120;border:1px solid rgba(148,163,184,0.16);margin-bottom:14px;">',
        '    <div style="font-size:12px;font-weight:700;color:#E2E8F0;margin-bottom:10px;">Log New Trade Entry</div>',
        '    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin-bottom:8px;">',
        '      <input id="bp-jrn-pair" type="text" placeholder="Pair (e.g. BTCUSDT, XAUUSD)" style="padding:8px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:13px;" />',
        '      <select id="bp-jrn-side" style="padding:8px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:13px;">',
        '        <option value="BUY">BUY (Long)</option>',
        '        <option value="SELL">SELL (Short)</option>',
        '      </select>',
        '      <select id="bp-jrn-session" style="padding:8px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:13px;">',
        '        <option value="London">London Session</option>',
        '        <option value="New York">New York Session</option>',
        '        <option value="Asian">Asian Session</option>',
        '      </select>',
        '      <input id="bp-jrn-entry" type="number" step="any" placeholder="Entry Price" style="padding:8px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:13px;" />',
        '      <input id="bp-jrn-exit" type="number" step="any" placeholder="Exit Price" style="padding:8px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:13px;" />',
        '      <input id="bp-jrn-rr" type="text" placeholder="R:R (e.g. 1:2.5)" style="padding:8px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:13px;" />',
        '      <input id="bp-jrn-pnl" type="number" step="0.01" placeholder="P&L ($ / BP)" style="padding:8px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:13px;" />',
        '    </div>',
        '    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:8px;margin-bottom:8px;">',
        '      <input id="bp-jrn-setup" type="text" placeholder="Setup / Strategy (Breakout, OB, Pullback)" style="padding:8px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:13px;" />',
        '      <select id="bp-jrn-mood" style="padding:8px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:13px;">',
        '        <option value="Disciplined / Calm">Mood: Disciplined / Calm</option>',
        '        <option value="Confident">Mood: Confident</option>',
        '        <option value="FOMO / Hurried">Mood: FOMO / Hurried</option>',
        '        <option value="Revenge / Frustrated">Mood: Revenge / Frustrated</option>',
        '      </select>',
        '      <select id="bp-jrn-rule" style="padding:8px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:13px;">',
        '        <option value="Followed Rules">Rule Check: Followed Rules</option>',
        '        <option value="Rule Breached">Rule Check: Rule Breached</option>',
        '      </select>',
        '    </div>',
        '    <div style="display:grid;grid-template-columns:1fr 1fr auto;gap:8px;align-items:center;">',
        '      <input id="bp-jrn-notes" type="text" placeholder="Trade thesis, entry trigger & execution notes..." style="padding:8px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:13px;" />',
        '      <input id="bp-jrn-lesson" type="text" placeholder="Mistake / Lesson to improve next trade..." style="padding:8px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:13px;" />',
        '      <button type="button" id="bp-jrn-save-btn" class="act-btn primary">Save Trade Log</button>',
        '    </div>',
        '  </div>',

        '  <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px;align-items:center;">',
        '    <input id="bp-jrn-filter-q" type="text" placeholder="Filter by pair, setup, or note..." style="flex:1;min-width:180px;padding:7px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:12px;" />',
        '    <select id="bp-jrn-filter-outcome" style="padding:7px 10px;border-radius:8px;border:1px solid rgba(148,163,184,0.24);background:#0F172A;color:#F8FAFC;font-size:12px;">',
        '      <option value="ALL">All Outcomes</option>',
        '      <option value="WIN">Wins Only</option>',
        '      <option value="LOSS">Losses Only</option>',
        '    </select>',
        '  </div>',

        '  <div class="table-wrap">',
        '    <table>',
        '      <thead>',
        '        <tr>',
        '          <th>Date / Session</th>',
        '          <th>Pair &amp; Side</th>',
        '          <th>Entry / Exit / R:R</th>',
        '          <th>P&amp;L</th>',
        '          <th>Setup &amp; Discipline</th>',
        '          <th>Notes &amp; Lesson</th>',
        '          <th>Action</th>',
        '        </tr>',
        '      </thead>',
        '      <tbody id="bp-jrn-tbody"></tbody>',
        '    </table>',
        '  </div>',
        '</div>'
      ].join("");

      ticketsView.parentNode.insertBefore(sec, ticketsView);

      document.getElementById("bp-jrn-save-btn").addEventListener("click", function () {
        const pair = ((document.getElementById("bp-jrn-pair").value) || "BTCUSDT").trim().toUpperCase();
        const side = (document.getElementById("bp-jrn-side").value || "BUY").trim();
        const session = (document.getElementById("bp-jrn-session").value || "London").trim();
        const entry = (document.getElementById("bp-jrn-entry").value || "").trim();
        const exitPx = (document.getElementById("bp-jrn-exit").value || "").trim();
        const rr = ((document.getElementById("bp-jrn-rr").value) || "1:1").trim();
        const pnl = Number(document.getElementById("bp-jrn-pnl").value || 0);
        const setup = ((document.getElementById("bp-jrn-setup").value) || "Standard Setup").trim();
        const mood = (document.getElementById("bp-jrn-mood").value || "Disciplined / Calm").trim();
        const rule = (document.getElementById("bp-jrn-rule").value || "Followed Rules").trim();
        const notes = ((document.getElementById("bp-jrn-notes").value) || "").trim();
        const lesson = ((document.getElementById("bp-jrn-lesson").value) || "").trim();

        const acc = getAccountKey();
        const map = readMap();
        map[acc] = Array.isArray(map[acc]) ? map[acc] : [];
        map[acc].unshift({
          id: "JRN-" + Date.now().toString().slice(-6),
          date: new Date().toLocaleDateString([], { month: "short", day: "2-digit" }),
          session: session,
          pair: pair,
          side: side,
          entry: entry || "-",
          exit: exitPx || "-",
          rr: rr,
          pnl: isNaN(pnl) ? 0 : pnl,
          setup: setup,
          mood: mood,
          rule: rule,
          notes: notes || "No execution notes added",
          lesson: lesson || "Keep discipline consistent"
        });
        writeMap(map);

        ["bp-jrn-pair", "bp-jrn-entry", "bp-jrn-exit", "bp-jrn-rr", "bp-jrn-pnl", "bp-jrn-setup", "bp-jrn-notes", "bp-jrn-lesson"].forEach(function (id) {
          const el = document.getElementById(id);
          if (el) el.value = "";
        });
        renderJournal();
      });

      document.getElementById("bp-jrn-filter-q").addEventListener("input", renderJournal);
      document.getElementById("bp-jrn-filter-outcome").addEventListener("change", renderJournal);
      document.getElementById("bp-jrn-export-btn").addEventListener("click", function () {
        const acc = getAccountKey();
        const entries = readMap()[acc] || [];
        const blob = new Blob([JSON.stringify({ account: acc, exportedAt: new Date().toISOString(), entries: entries }, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "bharatpips-journal-" + acc + ".json";
        a.click();
        URL.revokeObjectURL(url);
      });
    }
  }

  function renderJournal() {
    buildJournalView();
    const tbody = document.getElementById("bp-jrn-tbody");
    if (!tbody) return;

    const acc = getAccountKey();
    const allEntries = Array.isArray(readMap()[acc]) ? readMap()[acc] : [];

    const total = allEntries.length;
    const wins = allEntries.filter(function (e) { return Number(e.pnl || 0) > 0; }).length;
    const winRate = total ? Math.round((wins / total) * 100) : 0;
    const netPnl = allEntries.reduce(function (s, e) { return s + Number(e.pnl || 0); }, 0);
    const rulesOk = allEntries.filter(function (e) { return !/breach/i.test(String(e.rule || "")); }).length;
    const rulePct = total ? Math.round((rulesOk / total) * 100) : 100;

    const sub = document.getElementById("bp-jrn-sub");
    if (sub) sub.textContent = "Account: " + acc + " ? Saved automatically per user";

    const pill = document.getElementById("bp-jrn-summary-pill");
    if (pill) {
      pill.textContent = total + " TRADES ? " + winRate + "% WIN ? " + (netPnl >= 0 ? "+" : "") + netPnl.toFixed(2);
    }

    const kCount = document.getElementById("bp-jrn-kpi-count");
    const kWin = document.getElementById("bp-jrn-kpi-winrate");
    const kPnl = document.getElementById("bp-jrn-kpi-pnl");
    const kRules = document.getElementById("bp-jrn-kpi-rules");
    if (kCount) kCount.textContent = String(total);
    if (kWin) kWin.textContent = winRate + "%";
    if (kPnl) {
      kPnl.textContent = (netPnl >= 0 ? "+" : "") + netPnl.toFixed(2);
      kPnl.style.color = netPnl >= 0 ? "#34D399" : "#FCA5A5";
    }
    if (kRules) kRules.textContent = rulePct + "%";

    const q = ((document.getElementById("bp-jrn-filter-q") || {}).value || "").trim().toLowerCase();
    const outcome = ((document.getElementById("bp-jrn-filter-outcome") || {}).value || "ALL");

    const filtered = allEntries.filter(function (item) {
      const p = Number(item.pnl || 0);
      if (outcome === "WIN" && !(p > 0)) return false;
      if (outcome === "LOSS" && !(p < 0)) return false;
      if (!q) return true;
      const hay = [item.pair, item.side, item.setup, item.notes, item.lesson, item.mood, item.rule].join(" ").toLowerCase();
      return hay.includes(q);
    });

    tbody.innerHTML = "";
    if (!filtered.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 7;
      td.textContent = "No detailed journal trades logged yet for this account.";
      td.style.color = "#94A3B8";
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    filtered.forEach(function (item) {
      const tr = document.createElement("tr");
      const pVal = Number(item.pnl || 0);

      const c1 = document.createElement("td");
      c1.textContent = (item.date || "-") + " ? " + (item.session || "London");

      const c2 = document.createElement("td");
      c2.textContent = (item.pair || "-") + " (" + (item.side || "-") + ")";

      const c3 = document.createElement("td");
      c3.textContent = (item.entry || "-") + " -> " + (item.exit || "-") + " ? R:R " + (item.rr || "-");

      const c4 = document.createElement("td");
      c4.textContent = (pVal >= 0 ? "+" : "") + pVal.toFixed(2);
      c4.style.color = pVal >= 0 ? "#34D399" : "#FCA5A5";
      c4.style.fontWeight = "700";

      const c5 = document.createElement("td");
      c5.textContent = (item.setup || "-") + " ? " + (item.rule || "Followed Rules") + " ? " + (item.mood || "");

      const c6 = document.createElement("td");
      c6.textContent = (item.notes || "-") + " | Lesson: " + (item.lesson || "-");

      const c7 = document.createElement("td");
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.textContent = "Delete";
      delBtn.style.cssText =
        "padding:3px 8px;border-radius:6px;border:1px solid rgba(248,113,113,0.4);background:rgba(239,68,68,0.14);color:#FCA5A5;font-size:11px;cursor:pointer;";
      delBtn.addEventListener("click", function () {
        const curMap = readMap();
        curMap[acc] = (curMap[acc] || []).filter(function (x) { return x.id !== item.id; });
        writeMap(curMap);
        renderJournal();
      });
      c7.appendChild(delBtn);

      [c1, c2, c3, c4, c5, c6, c7].forEach(function (td) { tr.appendChild(td); });
      tbody.appendChild(tr);
    });
  }

  document.addEventListener("DOMContentLoaded", function () {
    buildJournalView();
    renderJournal();
  });

  setInterval(function () {
    buildJournalView();
    renderJournal();
  }, 1500);
})();
</script>


<script>
(function () {
  if (window.__bpAntiBlinkStabilizerLoaded) return;
  window.__bpAntiBlinkStabilizerLoaded = true;

  // Throttle heavy DOM syncs so UI never flickers while user types or views screens
  let lastSyncAt = 0;
  function safeStabilize() {
    const now = Date.now();
    if (now - lastSyncAt < 2500) return;
    lastSyncAt = now;

    const activeEl = document.activeElement;
    if (activeEl && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA" || activeEl.tagName === "SELECT")) {
      return;
    }

    if (window.__BP_JOURNAL_ACTIVE__) {
      const jSec = document.getElementById("view-journal");
      const ovSec = document.getElementById("view-overview");
      if (jSec && jSec.style.display !== "block") {
        jSec.style.display = "block";
        jSec.classList.add("active");
      }
      if (ovSec && ovSec.classList.contains("active")) {
        ovSec.classList.remove("active");
        ovSec.style.display = "none";
      }
    }
  }

  setInterval(safeStabilize, 2500);
})();
</script>



<script src="https://checkout.razorpay.com/v1/checkout.js"></script>
<script>
(function () {
  var FX_KEY = "bp_fx_usd_to_inr_v3";
  var CPN_KEY = "bp_coupons_v3";
  var fxRate = Number(localStorage.getItem(FX_KEY)) || 92;
  var chargePct = 2.5;
  var coupons = [];
  try { coupons = JSON.parse(localStorage.getItem(CPN_KEY) || "[]"); } catch (e) { coupons = []; }
  if (!Array.isArray(coupons) || coupons.length === 0) {
    coupons = [
      { code: "SAVE10", kind: "OFF_PERCENT", value: 10, scope: "ALL" },
      { code: "FLAT500", kind: "OFF_FLAT", value: 500, scope: "ALL" },
      { code: "BONUS25", kind: "BONUS_BP", value: 25, scope: "WALLET" }
    ];
  }
  var appliedCode = "";
  window.__BP_FX_RATE__ = fxRate;
  function isWalletActive() {
    var vw = document.getElementById("view-wallet");
    if (vw) {
      var st = window.getComputedStyle(vw);
      if (st.display !== "none" && st.visibility !== "hidden") return vw;
    }
    var activePill = document.querySelector(".topbar .pill, [class*=\"pill\"]");
    if (activePill && (activePill.textContent || "").toUpperCase().indexOf("WALLET") !== -1) {
      return document.querySelector("main") || document.body;
    }
    return null;
  }
  function cleanLegacyWalletDom(root) {
    if (!root) return;
    var cards = Array.prototype.slice.call(root.querySelectorAll(".galaxy-card, .card, [class*=\"card\"], [class*=\"panel\"]"));
    cards.forEach(function (el) {
      if (el.id === "bp-new-wallet-checkout") return;
      var txt = el.textContent || "";
      if (txt.indexOf("SCAN QR TO PAY") !== -1 || txt.indexOf("BP Coin Withdrawal") !== -1 || txt.indexOf("BP Coin Ledger") !== -1 || txt.indexOf("No BP Coin transactions yet") !== -1) {
        el.style.display = "none";
      }
    });
  }
  function findCoupon(code) {
    var up = (code || "").trim().toUpperCase();
    if (!up) return null;
    for (var i = 0; i < coupons.length; i++) {
      if (String(coupons[i].code || "").toUpperCase() === up) return coupons[i];
    }
    return null;
  }
  function calcSummary() {
    var bpInp = document.getElementById("bp-new-bp-amt");
    var bp = Math.max(1, Number(bpInp && bpInp.value) || 100);
    var rate = fxRate > 0 ? fxRate : 92;
    var usd = bp;
    var baseRs = bp * rate;
    var cpn = findCoupon(appliedCode);
    var discRs = 0;
    var bonusBp = 0;
    var discLabel = "Rs. 0.00";
    if (cpn) {
      if (cpn.kind === "OFF_PERCENT") {
        discRs = (baseRs * Number(cpn.value || 0)) / 100;
        discLabel = "-Rs. " + discRs.toFixed(2) + " (" + cpn.value + "% OFF)";
      } else if (cpn.kind === "OFF_FLAT") {
        discRs = Math.min(baseRs, Number(cpn.value || 0));
        discLabel = "-Rs. " + discRs.toFixed(2) + " (OFF Rs. " + cpn.value + ")";
      } else if (cpn.kind === "BONUS_BP") {
        bonusBp = Math.max(0, Number(cpn.value || 0));
        discLabel = "+" + bonusBp + " Bonus BP";
      } else if (cpn.kind === "BONUS_PERCENT") {
        bonusBp = Number(((bp * Number(cpn.value || 0)) / 100).toFixed(2));
        discLabel = "+" + bonusBp + " Bonus BP (" + cpn.value + "%)";
      }
    }
    var netRs = Math.max(1, baseRs - discRs);
    var otherRs = (netRs * chargePct) / 100;
    var totalRs = netRs + otherRs;
    return { bp: bp, usd: usd, bonusBp: bonusBp, totalBp: bp + bonusBp, rate: rate, baseRs: baseRs, discRs: discRs, discLabel: discLabel, otherRs: otherRs, totalRs: totalRs };
  }
  function updateSummaryUi() {
    var s = calcSummary();
    var elRate = document.getElementById("bp-sum-rate");
    var elUsd = document.getElementById("bp-sum-usd");
    var elBase = document.getElementById("bp-sum-base");
    var elDisc = document.getElementById("bp-sum-disc");
    var elCharge = document.getElementById("bp-sum-charge");
    var elTotal = document.getElementById("bp-sum-total");
    if (elRate) elRate.textContent = "1 BP = $1 ? Rate: 1$ = Rs. " + s.rate.toFixed(2);
    if (elUsd) elUsd.textContent = "$" + s.usd.toFixed(2) + " (" + s.totalBp + " BP)";
    if (elBase) elBase.textContent = "Rs. " + s.baseRs.toFixed(2);
    if (elDisc) elDisc.textContent = s.discLabel;
    if (elCharge) elCharge.textContent = "Rs. " + s.otherRs.toFixed(2) + " (2.5%)";
    if (elTotal) elTotal.textContent = "Rs. " + s.totalRs.toFixed(2);
  }
  function setStatus(msg, isErr) {
    var el = document.getElementById("bp-new-status");
    if (!el) return;
    el.textContent = msg;
    el.style.color = isErr ? "#f87171" : "#34d399";
  }
  function ensureWalletCheckout() {
    var host = isWalletActive();
    if (!host) return;
    cleanLegacyWalletDom(host);
    if (!document.getElementById("bp-new-wallet-checkout")) {
      var box = document.createElement("div");
      box.id = "bp-new-wallet-checkout";
      box.style.cssText = "max-width:760px;margin:16px 0;padding:20px;border-radius:14px;background:#0c1426;border:1px solid rgba(148,163,184,0.22);color:#f8fafc;";
      box.innerHTML =
        "<div style=\"display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px;\">" +
          "<div><div style=\"font-size:16px;font-weight:700;\">Instant Deposit Checkout</div><div id=\"bp-sum-rate\" style=\"font-size:12px;color:#94a3b8;\">1 BP = $1 ? Rate: 1$ = Rs. " + fxRate.toFixed(2) + "</div></div>" +
          "<span id=\"bp-sum-usd\" style=\"padding:5px 12px;border-radius:999px;background:rgba(16,185,129,0.14);color:#6ee7b7;font-size:12px;font-weight:700;border:1px solid rgba(16,185,129,0.35);\">$100.00 (100 BP)</span>" +
        "</div>" +
        "<div style=\"display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;\">" +
          "<div><label style=\"display:block;font-size:12px;color:#cbd5e1;margin-bottom:5px;\">Amount in BP (1 BP = $1)</label><input id=\"bp-new-bp-amt\" type=\"number\" min=\"1\" step=\"1\" value=\"100\" style=\"width:100%;box-sizing:border-box;padding:9px 11px;border-radius:9px;border:1px solid #334155;background:#060a14;color:#fff;font-size:14px;font-weight:600;\" /></div>" +
          "<div><label style=\"display:block;font-size:12px;color:#cbd5e1;margin-bottom:5px;\">Coupon Code</label><div style=\"display:flex;gap:8px;\"><input id=\"bp-new-cpn-code\" type=\"text\" placeholder=\"SAVE10 / FLAT500 / BONUS25\" style=\"flex:1;box-sizing:border-box;padding:9px 11px;border-radius:9px;border:1px solid #334155;background:#060a14;color:#fff;font-size:13px;text-transform:uppercase;\" /><button type=\"button\" id=\"bp-new-cpn-btn\" style=\"padding:9px 14px;border-radius:9px;border:1px solid #3b82f6;background:rgba(59,130,246,0.18);color:#93c5fd;font-size:12px;font-weight:700;cursor:pointer;\">Apply</button></div></div>" +
        "</div>" +
        "<div style=\"margin-top:14px;padding:12px 14px;border-radius:10px;background:#070d1a;border:1px solid rgba(148,163,184,0.14);font-size:13px;display:grid;gap:6px;\">" +
          "<div style=\"display:flex;justify-content:space-between;\"><span style=\"color:#94a3b8;\">Base INR Amount</span><span id=\"bp-sum-base\">Rs. 0.00</span></div>" +
          "<div style=\"display:flex;justify-content:space-between;\"><span style=\"color:#94a3b8;\">Coupon Discount / Bonus</span><span id=\"bp-sum-disc\" style=\"color:#38bdf8;\">Rs. 0.00</span></div>" +
          "<div style=\"display:flex;justify-content:space-between;\"><span style=\"color:#94a3b8;\">Other Charge (2.5%)</span><span id=\"bp-sum-charge\" style=\"color:#fbbf24;\">Rs. 0.00 (2.5%)</span></div>" +
          "<div style=\"display:flex;justify-content:space-between;padding-top:8px;border-top:1px solid rgba(148,163,184,0.14);font-size:16px;font-weight:700;\"><span>Total Payable</span><span id=\"bp-sum-total\">Rs. 0.00</span></div>" +
        "</div>" +
        "<div style=\"display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-top:14px;\">" +
          "<div id=\"bp-new-status\" style=\"font-size:12px;color:#cbd5e1;\"></div>" +
          "<button type=\"button\" id=\"bp-new-pay-btn\" style=\"padding:10px 20px;border-radius:9px;border:none;background:#10b981;color:#04130d;font-size:14px;font-weight:700;cursor:pointer;\">Proceed to Payment</button>" +
        "</div>";
      host.appendChild(box);
      document.getElementById("bp-new-bp-amt").addEventListener("input", updateSummaryUi);
      document.getElementById("bp-new-cpn-btn").addEventListener("click", function () {
        appliedCode = (document.getElementById("bp-new-cpn-code").value || "").trim().toUpperCase();
        var hit = findCoupon(appliedCode);
        if (!appliedCode) setStatus("Coupon removed.", false);
        else if (!hit) setStatus("Invalid coupon code.", true);
        else setStatus("Applied " + hit.code + ".", false);
        updateSummaryUi();
      });
      document.getElementById("bp-new-pay-btn").addEventListener("click", async function () {
        var s = calcSummary();
        var paise = Math.round(s.totalRs * 100);
        if (paise < 100) { setStatus("Minimum total is Rs. 1.00.", true); return; }
        if (typeof window.Razorpay !== "function") { setStatus("Checkout SDK unavailable.", true); return; }
        var pBtn = document.getElementById("bp-new-pay-btn");
        pBtn.disabled = true;
        setStatus("Creating order...", false);
        try {
          var r = await fetch("/api/create-order", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ amount: paise, currency: "INR", receipt: "bp_" + Date.now() }) });
          var d = await r.json();
          if (!r.ok || !d.order_id) { pBtn.disabled = false; setStatus(d.error || "Order failed.", true); return; }
          var modal = new window.Razorpay({
            key: d.key_id,
            amount: d.amount,
            currency: d.currency || "INR",
            name: "BharatPips",
            description: s.totalBp + " BP ($" + s.totalBp + ") ? Rs. " + s.totalRs.toFixed(2),
            order_id: d.order_id,
            handler: async function (resp) {
              setStatus("Verifying payment...", false);
              var vr = await fetch("/api/verify-payment", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ razorpay_order_id: resp.razorpay_order_id, razorpay_payment_id: resp.razorpay_payment_id, razorpay_signature: resp.razorpay_signature }) });
              var vd = await vr.json();
              pBtn.disabled = false;
              if (vr.ok && vd.verified) setStatus("Payment verified! Ref: " + resp.razorpay_payment_id, false);
              else setStatus(vd.error || "Signature check failed.", true);
            },
            modal: { ondismiss: function () { pBtn.disabled = false; setStatus("Payment cancelled.", true); } }
          });
          modal.on("payment.failed", function (ev) { pBtn.disabled = false; setStatus((ev && ev.error && ev.error.description) || "Payment failed.", true); });
          modal.open();
        } catch (e) { pBtn.disabled = false; setStatus("Network error.", true); }
      });
    }
    updateSummaryUi();
  }
  function ensureAdminFxAndCoupons() {
    if (document.getElementById("bp-admin-fx-cpn-panel")) return;
    var adm = document.getElementById("view-admin") || document.querySelector("[id*=\"admin\"]");
    if (!adm) return;
    var p = document.createElement("div");
    p.id = "bp-admin-fx-cpn-panel";
    p.style.cssText = "margin:16px 0;padding:16px;border-radius:12px;background:#0c1426;border:1px solid rgba(59,130,246,0.35);color:#f8fafc;display:grid;gap:12px;";
    p.innerHTML =
      "<div style=\"display:flex;gap:8px;align-items:center;flex-wrap:wrap;\"><strong style=\"font-size:13px;\">1$ = Rs. Rate:</strong><input id=\"bp-a-fx\" type=\"number\" min=\"1\" step=\"0.01\" value=\"" + fxRate + "\" style=\"width:100px;padding:7px 9px;border-radius:8px;border:1px solid #334155;background:#060a14;color:#fff;font-size:13px;\" /><button type=\"button\" id=\"bp-a-fx-save\" style=\"padding:7px 12px;border-radius:8px;border:none;background:#2563eb;color:#fff;font-size:12px;font-weight:700;cursor:pointer;\">Save Rate</button><span id=\"bp-a-fx-st\" style=\"font-size:12px;color:#93c5fd;\"></span></div>" +
      "<div style=\"display:flex;gap:8px;align-items:center;flex-wrap:wrap;\"><strong style=\"font-size:13px;\">New Coupon:</strong><input id=\"bp-a-c-code\" type=\"text\" placeholder=\"CODE\" style=\"width:110px;padding:7px 9px;border-radius:8px;border:1px solid #334155;background:#060a14;color:#fff;font-size:12px;text-transform:uppercase;\" /><select id=\"bp-a-c-kind\" style=\"padding:7px 9px;border-radius:8px;border:1px solid #334155;background:#060a14;color:#fff;font-size:12px;\"><option value=\"OFF_PERCENT\">OFF %</option><option value=\"OFF_FLAT\">OFF Rs.</option><option value=\"BONUS_BP\">Bonus BP</option></select><input id=\"bp-a-c-val\" type=\"number\" min=\"1\" step=\"0.01\" placeholder=\"Value\" style=\"width:85px;padding:7px 9px;border-radius:8px;border:1px solid #334155;background:#060a14;color:#fff;font-size:12px;\" /><select id=\"bp-a-c-scope\" style=\"padding:7px 9px;border-radius:8px;border:1px solid #334155;background:#060a14;color:#fff;font-size:12px;\"><option value=\"ALL\">All</option><option value=\"WALLET\">Wallet</option><option value=\"COMPETITION\">Competition</option></select><button type=\"button\" id=\"bp-a-c-save\" style=\"padding:7px 12px;border-radius:8px;border:none;background:#10b981;color:#04130d;font-size:12px;font-weight:700;cursor:pointer;\">Add Coupon</button><span id=\"bp-a-c-st\" style=\"font-size:12px;color:#6ee7b7;\"></span></div>";
    adm.appendChild(p);
    document.getElementById("bp-a-fx-save").addEventListener("click", async function () {
      var v = Number(document.getElementById("bp-a-fx").value);
      if (!isFinite(v) || v <= 0) return;
      fxRate = v; window.__BP_FX_RATE__ = v; localStorage.setItem(FX_KEY, String(v));
      try { var r = await fetch("/api/fx-rate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ usdToInr: v }) }); var d = await r.json(); if (r.ok && d.usdToInr) { fxRate = Number(d.usdToInr); localStorage.setItem(FX_KEY, String(fxRate)); } } catch (e) {}
      document.getElementById("bp-a-fx-st").textContent = "Updated: 1$ = Rs. " + fxRate.toFixed(2);
      updateSummaryUi();
    });
    document.getElementById("bp-a-c-save").addEventListener("click", async function () {
      var code = (document.getElementById("bp-a-c-code").value || "").trim().toUpperCase();
      var kind = document.getElementById("bp-a-c-kind").value;
      var val = Number(document.getElementById("bp-a-c-val").value);
      var scope = document.getElementById("bp-a-c-scope").value;
      if (!code || !isFinite(val) || val <= 0) { document.getElementById("bp-a-c-st").textContent = "Enter valid code & value"; return; }
      var item = { code: code, kind: kind, value: val, scope: scope };
      var idx = coupons.findIndex(function (x) { return x.code === code; });
      if (idx >= 0) coupons[idx] = item; else coupons.unshift(item);
      localStorage.setItem(CPN_KEY, JSON.stringify(coupons));
      try { await fetch("/api/coupons", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(item) }); } catch (e) {}
      document.getElementById("bp-a-c-st").textContent = "Saved " + code;
      updateSummaryUi();
    });
  }
  fetch("/api/fx-rate").then(function (r) { return r.json(); }).then(function (d) { if (d && Number(d.usdToInr) > 0) { fxRate = Number(d.usdToInr); window.__BP_FX_RATE__ = fxRate; localStorage.setItem(FX_KEY, String(fxRate)); updateSummaryUi(); } }).catch(function () {});
  fetch("/api/coupons").then(function (r) { return r.json(); }).then(function (d) { if (d && Array.isArray(d.coupons) && d.coupons.length) { coupons = d.coupons; localStorage.setItem(CPN_KEY, JSON.stringify(coupons)); updateSummaryUi(); } }).catch(function () {});
  ensureWalletCheckout();
  ensureAdminFxAndCoupons();
  setInterval(function () { ensureWalletCheckout(); ensureAdminFxAndCoupons(); }, 800);
})();
</script>
<script>
(function () {
  if (window.__bpCleanWalletCheckoutLoaded) return;
  window.__bpCleanWalletCheckoutLoaded = true;

  var FX_KEY = "bp_fx_usd_to_inr_v3";
  var CPN_KEY = "bp_coupons_v3";
  var ACT_KEY = "bp_wallet_credit_log_v1";
  var BAL_KEY = "bp_user_bp_balance_v1";

  var fxRate = Number(localStorage.getItem(FX_KEY)) || 92;
  var otherChargePct = 2.5;
  var appliedCode = "";
  var isPaying = false;
  var processedPayments = new Set();

  function readJson(k, fb) {
    try { var d = JSON.parse(localStorage.getItem(k) || "null"); return d != null ? d : fb; } catch (_) { return fb; }
  }
  function writeJson(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {}
  }

  var coupons = readJson(CPN_KEY, []);
  if (!Array.isArray(coupons) || !coupons.length) {
    coupons = [
      { code: "SAVE10", kind: "OFF_PERCENT", value: 10, scope: "ALL" },
      { code: "FLAT500", kind: "OFF_FLAT", value: 500, scope: "ALL" },
      { code: "BONUS25", kind: "BONUS_BP", value: 25, scope: "WALLET" }
    ];
  }

  function getCurrentBpBalance() {
    var stored = Number(localStorage.getItem(BAL_KEY));
    if (Number.isFinite(stored) && stored > 0) return stored;
    try {
      if (window.currentState && Array.isArray(window.currentState.users)) {
        var em = String(localStorage.getItem("bp_user_email") || "").toLowerCase();
        var u = window.currentState.users.find(function (x) { return String(x.email || "").toLowerCase() === em; });
        if (u && Number.isFinite(Number(u.walletBpc))) return Number(u.walletBpc);
      }
    } catch (_) {}
    return Number.isFinite(stored) ? stored : 0;
  }

  function setCurrentBpBalance(newBal) {
    var safe = Math.max(0, Number((Number(newBal) || 0).toFixed(2)));
    try { localStorage.setItem(BAL_KEY, String(safe)); } catch (_) {}
    try {
      if (window.currentState && Array.isArray(window.currentState.users)) {
        var em = String(localStorage.getItem("bp_user_email") || "").toLowerCase();
        var u = window.currentState.users.find(function (x) { return String(x.email || "").toLowerCase() === em; });
        if (u) u.walletBpc = safe;
      }
      if (typeof window.render === "function" && window.currentState) {
        window.render(window.currentState);
      }
    } catch (_) {}
    var pill = document.getElementById("bp-coin-amount");
    if (pill) pill.textContent = String(safe);
  }

  function findCoupon(code) {
    var up = String(code || "").trim().toUpperCase();
    if (!up) return null;
    for (var i = 0; i < coupons.length; i++) {
      if (String(coupons[i].code || "").toUpperCase() === up) return coupons[i];
    }
    return null;
  }

  function computeQuote() {
    var amtEl = document.getElementById("bp-wlt-amt");
    var bp = Math.max(1, Number(amtEl && amtEl.value) || 100);
    var rate = fxRate > 0 ? fxRate : 92;
    var baseInr = bp * rate;
    var cpn = findCoupon(appliedCode);
    var discInr = 0;
    var bonusBp = 0;
    var discText = "None";

    if (cpn) {
      if (cpn.kind === "OFF_PERCENT") {
        discInr = (baseInr * Number(cpn.value || 0)) / 100;
        discText = "-Rs. " + discInr.toFixed(2) + " (" + cpn.value + "% OFF)";
      } else if (cpn.kind === "OFF_FLAT") {
        discInr = Math.min(baseInr, Number(cpn.value || 0));
        discText = "-Rs. " + discInr.toFixed(2) + " (Rs. " + cpn.value + " OFF)";
      } else if (cpn.kind === "BONUS_BP") {
        bonusBp = Math.max(0, Number(cpn.value || 0));
        discText = "+" + bonusBp + " Bonus BP";
      } else if (cpn.kind === "BONUS_PERCENT") {
        bonusBp = Number(((bp * Number(cpn.value || 0)) / 100).toFixed(2));
        discText = "+" + bonusBp + " Bonus BP (" + cpn.value + "%)";
      }
    }

    var netInr = Math.max(1, baseInr - discInr);
    var chargeInr = (netInr * otherChargePct) / 100;
    var totalInr = netInr + chargeInr;
    var totalBp = Number((bp + bonusBp).toFixed(2));

    return {
      bp: bp,
      bonusBp: bonusBp,
      totalBp: totalBp,
      rate: rate,
      baseInr: baseInr,
      discInr: discInr,
      discText: discText,
      chargeInr: chargeInr,
      totalInr: totalInr
    };
  }

  function setWalletMsg(msg, isErr) {
    var el = document.getElementById("bp-wlt-status");
    if (!el) return;
    el.textContent = msg;
    el.style.color = isErr ? "#F87171" : "#34D399";
  }

  function renderActivityLog() {
    var tbody = document.getElementById("bp-wlt-activity-rows");
    if (!tbody) return;
    var logs = readJson(ACT_KEY, []);
    tbody.innerHTML = "";
    if (!Array.isArray(logs) || !logs.length) {
      var tr = document.createElement("tr");
      var td = document.createElement("td");
      td.colSpan = 5;
      td.className = "muted";
      td.textContent = "No BP credit transactions yet.";
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    logs.slice(0, 20).forEach(function (row) {
      var tr = document.createElement("tr");
      [row.time || "-", row.type || "Instant Credit", "+" + Number(row.creditedBp || 0) + " BP", "Rs. " + Number(row.paidInr || 0).toFixed(2), row.ref || "-"].forEach(function (txt) {
        var td = document.createElement("td");
        td.textContent = txt;
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
  }

  function refreshWalletUi() {
    var q = computeQuote();
    var bal = getCurrentBpBalance();
    var balPill = document.getElementById("bp-wlt-bal-pill");
    var rateEl = document.getElementById("bp-wlt-rate");
    var bpSumEl = document.getElementById("bp-wlt-bp-summary");
    var baseEl = document.getElementById("bp-wlt-base-inr");
    var discEl = document.getElementById("bp-wlt-disc");
    var chgEl = document.getElementById("bp-wlt-charge");
    var totEl = document.getElementById("bp-wlt-total");
    var clrBtn = document.getElementById("bp-wlt-clear-cpn");

    if (balPill) balPill.textContent = "Balance: " + bal + " BP ($" + bal.toFixed(2) + ")";
    if (rateEl) rateEl.textContent = "1$ = Rs. " + q.rate.toFixed(2);
    if (bpSumEl) bpSumEl.textContent = q.totalBp + " BP ($" + q.totalBp.toFixed(2) + ")";
    if (baseEl) baseEl.textContent = "Rs. " + q.baseInr.toFixed(2);
    if (discEl) discEl.textContent = q.discText;
    if (chgEl) chgEl.textContent = "Rs. " + q.chargeInr.toFixed(2);
    if (totEl) totEl.textContent = "Rs. " + q.totalInr.toFixed(2);
    if (clrBtn) clrBtn.style.display = appliedCode ? "inline-flex" : "none";
    renderActivityLog();
  }

  function creditConfirmedPayment(quote, paymentRef) {
    var cleanRef = String(paymentRef || ("TXN-" + Date.now()));
    if (processedPayments.has(cleanRef)) return;
    processedPayments.add(cleanRef);

    var nextBal = getCurrentBpBalance() + Number(quote.totalBp || 0);
    setCurrentBpBalance(nextBal);

    var logs = readJson(ACT_KEY, []);
    logs.unshift({
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      type: quote.bonusBp > 0 ? ("Credit + " + quote.bonusBp + " Bonus BP") : "Instant BP Credit",
      creditedBp: quote.totalBp,
      paidInr: quote.totalInr,
      ref: cleanRef
    });
    writeJson(ACT_KEY, logs.slice(0, 50));

    setWalletMsg("Confirmed! Credited +" + quote.totalBp + " BP ($" + quote.totalBp.toFixed(2) + ").", false);
    refreshWalletUi();
  }

  function bindWalletEvents() {
    document.querySelectorAll("[data-bp-quick]").forEach(function (btn) {
      if (btn.dataset.bpBound) return;
      btn.dataset.bpBound = "1";
      btn.addEventListener("click", function () {
        var inp = document.getElementById("bp-wlt-amt");
        if (inp) inp.value = String(btn.getAttribute("data-bp-quick") || "100");
        refreshWalletUi();
      });
    });

    var amtInp = document.getElementById("bp-wlt-amt");
    if (amtInp && !amtInp.dataset.bpBound) {
      amtInp.dataset.bpBound = "1";
      amtInp.addEventListener("input", refreshWalletUi);
    }

    var applyBtn = document.getElementById("bp-wlt-apply-cpn");
    if (applyBtn && !applyBtn.dataset.bpBound) {
      applyBtn.dataset.bpBound = "1";
      applyBtn.addEventListener("click", function () {
        var cpnInp = document.getElementById("bp-wlt-cpn");
        var code = String((cpnInp && cpnInp.value) || "").trim().toUpperCase();
        if (!code) {
          appliedCode = "";
          setWalletMsg("Enter a coupon code to apply.", true);
          refreshWalletUi();
          return;
        }
        var found = findCoupon(code);
        if (!found) {
          appliedCode = "";
          setWalletMsg("Coupon not valid.", true);
          refreshWalletUi();
          return;
        }
        appliedCode = found.code;
        setWalletMsg("Applied coupon " + found.code + ".", false);
        refreshWalletUi();
      });
    }

    var clrBtn = document.getElementById("bp-wlt-clear-cpn");
    if (clrBtn && !clrBtn.dataset.bpBound) {
      clrBtn.dataset.bpBound = "1";
      clrBtn.addEventListener("click", function () {
        appliedCode = "";
        var cpnInp = document.getElementById("bp-wlt-cpn");
        if (cpnInp) cpnInp.value = "";
        setWalletMsg("Coupon removed.", false);
        refreshWalletUi();
      });
    }

    var payBtn = document.getElementById("bp-wlt-pay-btn");
    if (payBtn && !payBtn.dataset.bpBound) {
      payBtn.dataset.bpBound = "1";
      payBtn.addEventListener("click", async function () {
        if (isPaying) return;
        var quote = computeQuote();
        var paise = Math.round(quote.totalInr * 100);
        if (paise < 100) {
          setWalletMsg("Minimum payable amount is Rs. 1.00.", true);
          return;
        }
        if (typeof window.Razorpay !== "function") {
          setWalletMsg("Checkout module could not load. Refresh and try again.", true);
          return;
        }

        isPaying = true;
        payBtn.disabled = true;
        setWalletMsg("Creating order...", false);

        try {
          var r = await fetch("/api/create-order", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              amount: paise,
              currency: "INR",
              receipt: "bp_wlt_" + Date.now(),
              notes: {
                bpRequested: String(quote.bp),
                bonusBp: String(quote.bonusBp),
                totalBp: String(quote.totalBp),
                couponCode: appliedCode || ""
              }
            })
          });
          var d = await r.json();
          if (!r.ok || !d || !d.order_id || !d.key_id) {
            isPaying = false;
            payBtn.disabled = false;
            setWalletMsg((d && d.error) || "Unable to start checkout.", true);
            return;
          }

          var checkout = new window.Razorpay({
            key: d.key_id,
            amount: d.amount,
            currency: d.currency || "INR",
            name: "BharatPips",
            description: quote.totalBp + " BP ($" + quote.totalBp.toFixed(2) + ") ? Rs. " + quote.totalInr.toFixed(2),
            order_id: d.order_id,
            handler: async function (resp) {
              setWalletMsg("Confirming payment...", false);
              try {
                var vr = await fetch("/api/verify-payment", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    razorpay_order_id: resp.razorpay_order_id,
                    razorpay_payment_id: resp.razorpay_payment_id,
                    razorpay_signature: resp.razorpay_signature,
                    creditedBp: quote.totalBp,
                    paidInr: quote.totalInr
                  })
                });
                var vd = await vr.json();
                isPaying = false;
                payBtn.disabled = false;
                if (vr.ok && vd && vd.verified) {
                  creditConfirmedPayment(quote, resp.razorpay_payment_id || resp.razorpay_order_id);
                } else {
                  setWalletMsg((vd && vd.error) || "Payment confirmation failed.", true);
                }
              } catch (_) {
                isPaying = false;
                payBtn.disabled = false;
                setWalletMsg("Could not confirm payment.", true);
              }
            },
            modal: {
              ondismiss: function () {
                isPaying = false;
                payBtn.disabled = false;
                setWalletMsg("Checkout closed. In Test Mode, try UPI ID test@razorpay or test card to complete.", true);
              }
            }
          });

          checkout.on("payment.failed", function (ev) {
            isPaying = false;
            payBtn.disabled = false;
            setWalletMsg(((ev && ev.error && ev.error.description) || "Payment did not complete") + " ? try test@razorpay or test card.", true);
          });

          checkout.open();
        } catch (_) {
          isPaying = false;
          payBtn.disabled = false;
          setWalletMsg("Network error while creating order.", true);
        }
      });
    }
  }

  fetch("/api/fx-rate")
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (d && Number(d.usdToInr) > 0) {
        fxRate = Number(d.usdToInr);
        localStorage.setItem(FX_KEY, String(fxRate));
        refreshWalletUi();
      }
    })
    .catch(function () {});

  fetch("/api/coupons")
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (d && Array.isArray(d.coupons) && d.coupons.length) {
        coupons = d.coupons;
        localStorage.setItem(CPN_KEY, JSON.stringify(coupons));
        refreshWalletUi();
      }
    })
    .catch(function () {});

  bindWalletEvents();
  refreshWalletUi();
  setInterval(function () {
    var latestRate = Number(localStorage.getItem(FX_KEY));
    if (Number.isFinite(latestRate) && latestRate > 0) fxRate = latestRate;
    var latestCoupons = readJson(CPN_KEY, null);
    if (Array.isArray(latestCoupons) && latestCoupons.length) coupons = latestCoupons;
    bindWalletEvents();
    refreshWalletUi();
  }, 1200);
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
