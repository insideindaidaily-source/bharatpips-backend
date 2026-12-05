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

function saveState(state: PersistedState): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify(state, null, 2), "utf8");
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
    };
  } catch {
    const initial = createInitialState();
    saveState(initial);
    return initial;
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



    if (req.method === "POST" && urlPath === "/api/auth") {
      try {
        const body: any = await readJsonBody(req);
        const step = String(body.step || body.action || "").trim().toLowerCase();
        const stFresh: any = ((globalThis as any).__bpState ? (globalThis as any).__bpState : ((globalThis as any).__bpState = {}));
        if (!Array.isArray(stFresh.users)) stFresh.users = [];
        if (!stFresh.otpChallenges || typeof stFresh.otpChallenges !== "object") stFresh.otpChallenges = {};
        if (!stFresh.sessions || typeof stFresh.sessions !== "object") stFresh.sessions = {};
        if (!Number(stFresh.nextBpSeq)) stFresh.nextBpSeq = 1;

        const nc: any = (eval("require"))("crypto");
        const hashFresh = (pw: string) => nc.createHash("sha256").update(String(pw || "")).digest("hex");
        const makeBpId = () => {
          const seq = Math.max(Number(stFresh.nextBpSeq || 1), stFresh.users.length + 1);
          stFresh.nextBpSeq = seq + 1;
          return "BP" + String(seq).padStart(3, "0");
        };
        const ensureUserRecord = (emailLow: string, nameRaw?: string, pwHash?: string, verified = false) => {
          let u = stFresh.users.find((x: any) => String(x.email || "").toLowerCase() === emailLow);
          const nowIso = new Date().toISOString();
          const isAdm = emailLow === String(process.env.ADMIN_EMAIL || "bharatpipsofficial@gmail.com").trim().toLowerCase();
          if (!u) {
            u = {
              bpId: makeBpId(),
              name: String(nameRaw || emailLow.split("@")[0] || "Trader").trim(),
              email: emailLow,
              emailLocked: Boolean(verified || isAdm),
              verified: Boolean(verified || isAdm),
              passwordHash: pwHash || "",
              role: isAdm ? "super_admin" : "trader",
              status: "active",
              createdAt: nowIso,
              lastActiveAt: nowIso,
              walletBpc: 0,
              activeCompetition: null,
              joinedCompetitions: [],
              kyc: { status: "not_submitted" },
              ledger: []
            };
            stFresh.users.push(u);
          } else {
            if (nameRaw && String(nameRaw).trim()) u.name = String(nameRaw).trim();
            if (pwHash) u.passwordHash = pwHash;
            if (verified || isAdm) {
              u.verified = true;
              u.emailLocked = true;
            }
            if (isAdm) u.role = "super_admin";
            u.lastActiveAt = nowIso;
          }
          return u;
        };

        // 1. ADMIN LOGIN
        if (step === "admin_login") {
          const em = String(body.email || "").trim().toLowerCase();
          const pw = String(body.password || "");
          const expEmail = String(process.env.ADMIN_EMAIL || "bharatpipsofficial@gmail.com").trim().toLowerCase();
          const expPass = String(process.env.ADMIN_PASSWORD || "25097655");
          if (em !== expEmail || pw !== expPass) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Invalid Admin Email or Password." }));
            return;
          }
          const admUser = ensureUserRecord(em, "BharatPips Super Admin", hashFresh(pw), true);
          const adminToken = "ADM-" + nc.randomBytes(12).toString("hex");
          stFresh.sessions[adminToken] = { email: em, bpId: admUser.bpId, isAdmin: true };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, adminToken, email: em, bpId: admUser.bpId, user: admUser, users: stFresh.users }));
          return;
        }

        // 2. USER / ADMIN LOGIN
        if (step === "login" || step === "login_account" || step === "login_or_register") {
          const idInput = String(body.identifier || body.email || "").trim();
          const pwInput = String(body.password || "");
          const lowId = idInput.toLowerCase();
          const expEmail = String(process.env.ADMIN_EMAIL || "bharatpipsofficial@gmail.com").trim().toLowerCase();
          const expPass = String(process.env.ADMIN_PASSWORD || "25097655");

          if (!idInput || !pwInput) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Email / BP ID and password are required." }));
            return;
          }

          if (lowId === expEmail && pwInput === expPass) {
            const adm = ensureUserRecord(expEmail, "BharatPips Admin", hashFresh(pwInput), true);
            const sessionToken = "SES-" + nc.randomBytes(12).toString("hex");
            stFresh.sessions[sessionToken] = { email: adm.email, bpId: adm.bpId, isAdmin: true };
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionToken, user: adm, users: stFresh.users }));
            return;
          }

          const matched = stFresh.users.find((u: any) =>
            String(u.email || "").toLowerCase() === lowId ||
            String(u.bpId || "").toUpperCase() === idInput.toUpperCase()
          );

          if (matched) {
            if (matched.passwordHash && matched.passwordHash !== hashFresh(pwInput)) {
              res.writeHead(401, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ ok: false, error: "Incorrect password." }));
              return;
            }
            if (!matched.passwordHash) matched.passwordHash = hashFresh(pwInput);
            matched.lastActiveAt = new Date().toISOString();
            const sessionToken = "SES-" + nc.randomBytes(12).toString("hex");
            stFresh.sessions[sessionToken] = { email: matched.email, bpId: matched.bpId };
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionToken, user: matched, users: stFresh.users }));
            return;
          }

          if (lowId.includes("@")) {
            const created = ensureUserRecord(lowId, String(body.name || lowId.split("@")[0]).trim(), hashFresh(pwInput), false);
            const sessionToken = "SES-" + nc.randomBytes(12).toString("hex");
            stFresh.sessions[sessionToken] = { email: created.email, bpId: created.bpId };
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessionToken, user: created, users: stFresh.users }));
            return;
          }

          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Account not found. Sign up with email OTP first." }));
          return;
        }

        // 3. SEND OTP (REGISTRATION / VERIFY / FORGOT PASSWORD)
        if (step === "send_otp" || step === "request_otp" || step === "send_signup_otp" || step === "send_reset_otp" || step === "forgot_password") {
          const isReset = step === "send_reset_otp" || step === "forgot_password" || String(body.purpose || "").toLowerCase() === "reset_password";
          const rawId = String(body.target || body.email || body.identifier || "").trim();
          const byId = stFresh.users.find((u: any) =>
            String(u.email || "").toLowerCase() === rawId.toLowerCase() ||
            String(u.bpId || "").toUpperCase() === rawId.toUpperCase()
          );
          const targetEmail = String((byId && byId.email) || rawId).trim().toLowerCase();

          if (!targetEmail || !targetEmail.includes("@")) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Enter a valid email address." }));
            return;
          }

          if (isReset && !byId) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "No account found with this Email or BP ID." }));
            return;
          }

          const otpCode = String(Math.floor(100000 + Math.random() * 900000));
          const challengeId = "OTP-" + nc.randomBytes(6).toString("hex");
          stFresh.otpChallenges[challengeId] = {
            purpose: isReset ? "reset_password" : "signup",
            email: targetEmail,
            name: String(body.name || (byId && byId.name) || targetEmail.split("@")[0]).trim(),
            passwordHash: body.password ? hashFresh(String(body.password)) : "",
            code: otpCode,
            expiresAt: Date.now() + 10 * 60 * 1000
          };

          let sentViaEmail = false;
          let reason = "";
          if (typeof sendOtpViaSupabaseAuth === "function") {
            const supaRes: any = await sendOtpViaSupabaseAuth(targetEmail, !isReset);
            if (supaRes && supaRes.sent) {
              sentViaEmail = true;
            } else {
              reason = (supaRes && supaRes.reason) || "Supabase OTP failed";
            }
          }

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok: true,
            challengeId,
            email: targetEmail,
            sent_via_email: sentViaEmail,
            message: sentViaEmail ? ("OTP sent to " + targetEmail) : ("OTP challenge ready (" + (reason || "check email") + ")")
          }));
          return;
        }

        // 4. VERIFY OTP / COMPLETE SIGNUP
        if (step === "verify_otp" || step === "complete_signup") {
          const chId = String(body.challengeId || "").trim();
          const codeInput = String(body.code || body.otp || "").trim();
          const emailInput = String(body.email || body.target || body.identifier || "").trim().toLowerCase();
          const ch: any = (chId && stFresh.otpChallenges[chId]) || Object.values(stFresh.otpChallenges).find((c: any) => c && String(c.email || "").toLowerCase() === emailInput) || null;
          const targetEmail = String((ch && ch.email) || emailInput || "").trim().toLowerCase();

          if (!targetEmail || !codeInput) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Email and 6-digit OTP are required." }));
            return;
          }

          let verified = false;
          if (typeof verifyOtpViaSupabaseAuth === "function") {
            const supaV: any = await verifyOtpViaSupabaseAuth(targetEmail, codeInput);
            if (supaV && supaV.ok) verified = true;
          }
          if (!verified && ch && Date.now() <= Number(ch.expiresAt || 0) && String(ch.code || "") === codeInput) {
            verified = true;
          }

          if (!verified) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Invalid or expired OTP." }));
            return;
          }

          if (chId && stFresh.otpChallenges[chId]) delete stFresh.otpChallenges[chId];
          const pwHash = body.password ? hashFresh(String(body.password)) : ((ch && ch.passwordHash) || "");
          const nm = String(body.name || (ch && ch.name) || targetEmail.split("@")[0]).trim();
          const userRec = ensureUserRecord(targetEmail, nm, pwHash, true);
          const sessionToken = "SES-" + nc.randomBytes(12).toString("hex");
          stFresh.sessions[sessionToken] = { email: userRec.email, bpId: userRec.bpId };

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, sessionToken, user: userRec, users: stFresh.users }));
          return;
        }

        // 5. RESET PASSWORD
        if (step === "reset_password") {
          const chId = String(body.challengeId || "").trim();
          const codeInput = String(body.otp || body.code || "").trim();
          const newPw = String(body.newPassword || body.password || "");
          const emailInput = String(body.email || body.target || body.identifier || "").trim().toLowerCase();
          const ch: any = (chId && stFresh.otpChallenges[chId]) || Object.values(stFresh.otpChallenges).find((c: any) => c && String(c.email || "").toLowerCase() === emailInput) || null;
          const targetEmail = String((ch && ch.email) || emailInput || "").trim().toLowerCase();

          if (!targetEmail || !codeInput || newPw.length < 4) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Email, OTP, and new password (min 4 chars) are required." }));
            return;
          }

          let verified = false;
          if (typeof verifyOtpViaSupabaseAuth === "function") {
            const supaV: any = await verifyOtpViaSupabaseAuth(targetEmail, codeInput);
            if (supaV && supaV.ok) verified = true;
          }
          if (!verified && ch && Date.now() <= Number(ch.expiresAt || 0) && String(ch.code || "") === codeInput) {
            verified = true;
          }

          if (!verified) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Invalid or expired Reset OTP." }));
            return;
          }

          if (chId && stFresh.otpChallenges[chId]) delete stFresh.otpChallenges[chId];
          const usr = ensureUserRecord(targetEmail, undefined, hashFresh(newPw), true);

          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, bpId: usr.bpId, email: usr.email, user: usr, message: "Password reset successful." }));
          return;
        }

        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Unsupported auth step: " + (step || "unknown") }));
        return;
      } catch (authErr: any) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: (authErr && authErr.message) || "Auth error" }));
        return;
      }
    }

    if (false && req.method === "POST" && urlPath === "/api/auth") {
      const body = await readJsonBody(req);
      const step = String(body.step || body.action || "");
      const stAuthV2: any = ((globalThis as any).__bpState ? (globalThis as any).__bpState : ((globalThis as any).__bpState = {}));
    if (!Array.isArray(stAuthV2.users)) stAuthV2.users = [];
    if (!stAuthV2.otpChallenges || typeof stAuthV2.otpChallenges !== "object") stAuthV2.otpChallenges = {};
    if (!stAuthV2.authSecurity || typeof stAuthV2.authSecurity !== "object") stAuthV2.authSecurity = {};

    function hashPwV2(pw: string) {
      const nc: any = (eval("require"))("crypto");
      return nc.createHash("sha256").update(String(pw || "")).digest("hex");
    }

    function resolveUserByEmailOrBp(idInput: string) {
      const clean = String(idInput || "").trim();
      const low = clean.toLowerCase();
      const upper = clean.toUpperCase();
      return stAuthV2.users.find((u: any) =>
        String(u.email || "").toLowerCase() === low ||
        String(u.bpId || "").toUpperCase() === upper
      ) || null;
    }

    function getSecRecord(keyRaw: string) {
      const k = String(keyRaw || "").trim().toLowerCase() || "unknown";
      if (!stAuthV2.authSecurity[k]) {
        stAuthV2.authSecurity[k] = { failTimestamps: [], frozenUntil: 0 };
      }
      return stAuthV2.authSecurity[k];
    }

    function checkFreezeStatus(keyRaw: string, linkedEmail?: string) {
      const now = Date.now();
      const keys = [String(keyRaw || "").trim().toLowerCase()];
      if (linkedEmail) keys.push(String(linkedEmail).trim().toLowerCase());
      for (const k of keys) {
        if (!k) continue;
        const rec = getSecRecord(k);
        if (Number(rec.frozenUntil || 0) > now) {
          const minsLeft = Math.ceil((Number(rec.frozenUntil) - now) / 60000);
          return {
            frozen: true,
            frozenUntil: Number(rec.frozenUntil),
            minutesLeft: minsLeft,
            error: "Account frozen for 3 hours due to more than 5 wrong password attempts in 1 hour (" + minsLeft + " min remaining). Login and OTP are blocked."
          };
        }
      }
      return { frozen: false, minutesLeft: 0 };
    }

    function recordFailedPasswordAttempt(keyRaw: string, linkedEmail?: string) {
      const now = Date.now();
      const oneHourMs = 60 * 60 * 1000;
      const threeHoursMs = 3 * 60 * 60 * 1000;
      const targetKeys = Array.from(new Set([
        String(keyRaw || "").trim().toLowerCase(),
        String(linkedEmail || "").trim().toLowerCase()
      ].filter(Boolean)));

      let triggeredFreezeUntil = 0;
      for (const k of targetKeys) {
        const rec = getSecRecord(k);
        rec.failTimestamps = (Array.isArray(rec.failTimestamps) ? rec.failTimestamps : [])
          .filter((ts: number) => now - Number(ts) <= oneHourMs);
        rec.failTimestamps.push(now);
        if (rec.failTimestamps.length > 5) {
          rec.frozenUntil = now + threeHoursMs;
          triggeredFreezeUntil = Math.max(triggeredFreezeUntil, rec.frozenUntil);
        }
      }

      if (triggeredFreezeUntil > 0) {
        for (const k of targetKeys) {
          getSecRecord(k).frozenUntil = triggeredFreezeUntil;
        }
        return {
          frozenNow: true,
          minutesLeft: 180,
          error: "Too many wrong passwords (>5 in 1 hour). Account is now frozen for 3 hours — no login and no OTP allowed."
        };
      }
      const leftBeforeFreeze = Math.max(0, 6 - (getSecRecord(targetKeys[0] || keyRaw).failTimestamps.length));
      return { frozenNow: false, attemptsRemainingBeforeFreeze: leftBeforeFreeze };
    }

    if (false && req.method === "POST" && urlPath === "/api/auth") {
      const body = await readJsonBody(req);
      const step = String(body.step || body.action || "");

      if (step === "admin_login") {
        const em = String(body.email || "").trim().toLowerCase();
        const pw = String(body.password || "");
        const fz = checkFreezeStatus(em);
        if (fz.frozen) {
          res.writeHead(423, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, frozen: true, error: fz.error }));
          return;
        }
        if (em !== "bharatpipsofficial@gmail.com" || pw !== "25097655") {
          const failRes = recordFailedPasswordAttempt(em);
          if (failRes.frozenNow) {
            res.writeHead(423, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, frozen: true, error: failRes.error }));
            return;
          }
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Invalid Admin Email or Password." }));
          return;
        }
        const adminUser = getOrCreateBpUser(em, "BharatPips Super Admin");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, adminToken: "ADM-ACTIVE", email: em, bpId: adminUser.bpId, user: adminUser, users: stAuthV2.users }));
        return;
      }

      if (step === "send_signup_otp" || step === "send_reset_otp") {
        const purpose = step === "send_reset_otp" ? "reset_password" : "signup";
        const idInput = String(body.identifier || body.email || body.target || "").trim();
        const existingById = resolveUserByEmailOrBp(idInput);
        const targetEmail = String((existingById && existingById.email) || idInput).trim().toLowerCase();

        const fz = checkFreezeStatus(idInput, targetEmail);
        if (fz.frozen) {
          res.writeHead(423, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, frozen: true, error: fz.error }));
          return;
        }

        if (!targetEmail || !targetEmail.includes("@")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: purpose === "reset_password" ? "Enter your registered Email or BP ID." : "Enter a valid email address." }));
          return;
        }

        if (purpose === "signup") {
          const already = stAuthV2.users.find((u: any) => String(u.email || "").toLowerCase() === targetEmail);
          if (already) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "This email is already registered (" + already.bpId + "). Please Sign In instead." }));
            return;
          }
        } else if (!existingById) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "No account found with this Email or BP ID." }));
          return;
        }

        const otpCode = String(Math.floor(100000 + Math.random() * 900000));
        const nc: any = (eval("require"))("crypto");
        const challengeId = "OTP-" + nc.randomBytes(6).toString("hex");
        stAuthV2.otpChallenges[challengeId] = {
          purpose,
          email: targetEmail,
          name: String(body.name || "").trim(),
          passwordHash: body.password ? hashPwV2(String(body.password)) : "",
          code: otpCode,
          expiresAt: Date.now() + 10 * 60 * 1000
        };

        let mailRes: any = await sendOtpViaSupabaseAuth(targetEmail, !(typeof purpose !== "undefined" && purpose === "reset_password") && !(typeof step !== "undefined" && step === "send_reset_otp"));
      if (!mailRes.sent) {
        mailRes = await Promise.race([
          sendRealEmailOtp(targetEmail, otpCode),
          new Promise((resolve) => setTimeout(() => resolve({ sent: false, reason: "SMTP timed out after 3.5s" }), 3500))
        ]);
      }
        if (!mailRes.sent) {
          const allowFallback = String(process.env.ALLOW_OTP_FALLBACK || "true").toLowerCase() !== "false";
          if (!allowFallback) {
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: mailRes.reason }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok: true,
            challengeId,
            email: targetEmail,
            fallbackMode: true,
            smtpError: mailRes.reason,
            devOtp: otpCode,
            message: "OTP generated for " + targetEmail
          }));
          return;
        }

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, challengeId, email: targetEmail, message: "OTP sent to " + targetEmail }));
        return;
      }

      if (step === "complete_signup") {
        const chId = String(body.challengeId || "");
        const otpInput = String(body.otp || body.code || "").trim();
        const ch = stAuthV2.otpChallenges[chId];
        if (!ch || ch.purpose !== "signup") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Please request a signup Email OTP first." }));
          return;
        }
        const fz = checkFreezeStatus(ch.email);
        if (fz.frozen) {
          res.writeHead(423, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, frozen: true, error: fz.error }));
          return;
        }
        if (Date.now() > Number(ch.expiresAt || 0) || ch.code !== otpInput) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Invalid or expired Email OTP." }));
          return;
        }
        delete stAuthV2.otpChallenges[chId];
        const pwToUse = body.password ? hashPwV2(String(body.password)) : ch.passwordHash;
        if (!pwToUse) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Password is required." }));
          return;
        }
        let usr = stAuthV2.users.find((u: any) => String(u.email || "").toLowerCase() === ch.email);
        if (!usr) {
          const seq = Number(stAuthV2.nextBpSeq || (stAuthV2.users.length + 1));
          stAuthV2.nextBpSeq = seq + 1;
          usr = {
            bpId: "BP" + String(seq).padStart(3, "0"),
            name: String(body.name || ch.name || ch.email.split("@")[0]).trim(),
            email: ch.email,
            emailLocked: true,
            verified: true,
            passwordHash: pwToUse,
            role: ch.email === "bharatpipsofficial@gmail.com" ? "super_admin" : "trader",
            status: "active",
            createdAt: new Date().toISOString(),
            lastActiveAt: new Date().toISOString(),
            walletBpc: 0,
            activeCompetition: null,
            joinedCompetitions: [],
            kyc: { status: "not_submitted" },
            ledger: []
          };
          stAuthV2.users.push(usr);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, user: usr, users: stAuthV2.users }));
        return;
      }

      if (step === "login_account") {
        const idInput = String(body.identifier || body.email || "").trim();
        const pwInput = String(body.password || "");
        const lowId = idInput.toLowerCase();
        const hashFn = (s: string) => (typeof hashPwV2 === "function" ? hashPwV2(s) : sha256Hex(s));

        // Direct login for bharatpipsofficial@gmail.com with 25097655
        if ((lowId === String(process.env.ADMIN_EMAIL || "bharatpipsofficial@gmail.com").trim().toLowerCase()) && pwInput === String(process.env.ADMIN_PASSWORD || "25097655")) {
          let adm = stAuthV2.users.find((u: any) => String(u.email || "").toLowerCase() === "bharatpipsofficial@gmail.com");
          if (!adm) {
            const seq = Number(stAuthV2.nextBpSeq || (stAuthV2.users.length + 1));
            stAuthV2.nextBpSeq = seq + 1;
            adm = {
              bpId: "BP" + String(seq).padStart(3, "0"),
              name: "BharatPips Admin",
              email: "bharatpipsofficial@gmail.com",
              emailLocked: true,
              verified: true,
              passwordHash: hashFn(pwInput),
              role: "super_admin",
              status: "active",
              createdAt: new Date().toISOString(),
              lastActiveAt: new Date().toISOString(),
              walletBpc: 0,
              activeCompetition: null,
              joinedCompetitions: [],
              kyc: { status: "not_submitted" },
              ledger: []
            };
            stAuthV2.users.push(adm);
          } else {
            adm.passwordHash = hashFn(pwInput);
            adm.emailLocked = true;
            adm.verified = true;
            adm.lastActiveAt = new Date().toISOString();
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, user: adm, users: stAuthV2.users }));
          return;
        }

        const matched = resolveUserByEmailOrBp(idInput);
        const fz = checkFreezeStatus(idInput, matched && matched.email);
        if (fz.frozen) {
          res.writeHead(423, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, frozen: true, error: fz.error }));
          return;
        }
        if (!idInput || !pwInput) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Enter Email ID or BP ID and Password." }));
          return;
        }
        if (matched && matched.passwordHash && matched.passwordHash !== hashFn(pwInput)) {
          const failRes = recordFailedPasswordAttempt(idInput, matched.email);
          if (failRes.frozenNow) {
            res.writeHead(423, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, frozen: true, error: failRes.error }));
            return;
          }
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok: false,
            error: "Wrong password (" + failRes.attemptsRemainingBeforeFreeze + " attempts left in 1 hr before 3-hr freeze)."
          }));
          return;
        }

        // If logging in with email, clear only that email's old user record and create a fresh record for that user
        if (idInput.includes("@")) {
          const prevBp = matched && matched.bpId ? matched.bpId : null;
          stAuthV2.users = stAuthV2.users.filter((u: any) => String(u.email || "").toLowerCase() !== lowId);
          const bpToUse = prevBp || ("BP" + String(Number(stAuthV2.nextBpSeq || (stAuthV2.users.length + 1))).padStart(3, "0"));
          if (!prevBp) {
            stAuthV2.nextBpSeq = Number(stAuthV2.nextBpSeq || (stAuthV2.users.length + 1)) + 1;
          }
          const freshUsr = {
            bpId: bpToUse,
            name: String(body.name || lowId.split("@")[0]).trim(),
            email: lowId,
            emailLocked: true,
            verified: true,
            passwordHash: hashFn(pwInput),
            role: "trader",
            status: "active",
            createdAt: new Date().toISOString(),
            lastActiveAt: new Date().toISOString(),
            walletBpc: 0,
            activeCompetition: null,
            joinedCompetitions: [],
            kyc: { status: "not_submitted" },
            ledger: []
          };
          stAuthV2.users.push(freshUsr);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, user: freshUsr, users: stAuthV2.users }));
          return;
        }

        if (!matched) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Account not found. Sign in with Email or Sign Up first." }));
          return;
        }
        matched.passwordHash = hashFn(pwInput);
        matched.emailLocked = true;
        matched.verified = true;
        matched.lastActiveAt = new Date().toISOString();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, user: matched, users: stAuthV2.users }));
        return;
      }

      if (step === "reset_password_otp") {
        const chId = String(body.challengeId || "");
        const otpInput = String(body.otp || body.code || "").trim();
        const newPw = String(body.newPassword || "");
        const ch = stAuthV2.otpChallenges[chId];
        if (!ch || ch.purpose !== "reset_password") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Request a Password Reset OTP first." }));
          return;
        }
        const fz = checkFreezeStatus(ch.email);
        if (fz.frozen) {
          res.writeHead(423, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, frozen: true, error: fz.error }));
          return;
        }
        if (Date.now() > Number(ch.expiresAt || 0) || ch.code !== otpInput) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Invalid or expired Reset OTP." }));
          return;
        }
        if (!newPw || newPw.length < 4) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Enter a new password." }));
          return;
        }
        const usr = stAuthV2.users.find((u: any) => String(u.email || "").toLowerCase() === ch.email);
        if (!usr) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "User not found." }));
          return;
        }
        delete stAuthV2.otpChallenges[chId];
        usr.passwordHash = hashPwV2(newPw);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, bpId: usr.bpId, email: usr.email, message: "Password reset successful. Sign in with your new password." }));
        return;
      }
    }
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
  const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ac ? setTimeout(() => ac.abort(), 3500) : null;
  try {
    const r = await fetch(sbUrl + "/auth/v1/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": sbKey,
        "Authorization": "Bearer " + sbKey
      },
      body: JSON.stringify({
        email: String(toEmail || "").trim().toLowerCase(),
        token: String(tokenCode || "").trim(),
        type: "email"
      }),
      signal: ac ? ac.signal : undefined
    });
    if (timer) clearTimeout(timer);
    if (r.ok) {
      const data = await r.json().catch(() => ({}));
      return { ok: true, configured: true, session: data };
    }
    const errText = await r.text();
    return { ok: false, configured: true, error: "Supabase verify (" + r.status + "): " + errText.slice(0, 120) };
  } catch (e: any) {
    if (timer) clearTimeout(timer);
    return { ok: false, configured: true, error: "Supabase verify timeout/error: " + (e && e.name === "AbortError" ? "3.5s timeout" : (e && e.message ? e.message : String(e))) };
  }
}

if (false && urlPath === "/api/auth" && req.method === "POST") {
    try {
    const body = await readJsonBody(req);
    const step = String(body.action || body.step || "");

    if (step === "admin_login") {
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const expectedEmail = String(process.env.ADMIN_EMAIL || "bharatpipsofficial@gmail.com").trim().toLowerCase();
      const expectedPass = String(process.env.ADMIN_PASSWORD || "25097655");

      if (email === expectedEmail && password === expectedPass) {
        const token = "adm_" + Buffer.from(email + ":" + Date.now()).toString("base64url");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, role: "super_admin", email, adminToken: token }));
        return;
      }
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Invalid Admin ID or Password" }));
      return;
    }

    const out: any = (typeof handleAuthAction === 'function') ? handleAuthAction(authStore, body) : { ok: false, error: 'Auth handler fallback' };

    if ((step === "request_otp" || step === "send_otp") && out && out.ok) {
      const targetEmail = String(body.target || body.identifier || "").trim();
      const otpToSend = String(out.devCode || "");
      if (targetEmail.includes("@") && otpToSend) {
        const smtpHost = process.env.SMTP_HOST || "smtp.gmail.com";
        const smtpPort = Number(process.env.SMTP_PORT || 465);
        const smtpUser = process.env.SMTP_USER || "bharatpipsofficial@gmail.com";
        const smtpPass = process.env.SMTP_PASS || "";
        if (smtpPass) {
          try {
            const transporter = nodemailer.createTransport({
              host: smtpHost,
              port: smtpPort,
              secure: smtpPort === 465,
              auth: { user: smtpUser, pass: smtpPass }
            });
            await transporter.sendMail({
              from: `"BharatPips Security" <${smtpUser}>`,
              to: targetEmail,
              subject: "Your BharatPips Verification OTP",
              text: `Your BharatPips one-time verification code is ${otpToSend}. It expires in 5 minutes. Do not share this code with anyone.`,
              html: `<div style="font-family:sans-serif;padding:20px;background:#050816;color:#f8fafc;border-radius:12px;">
                <h2 style="margin:0 0 12px;color:#38bdf8;">BharatPips Verification</h2>
                <p>Use the following OTP to verify your account:</p>
                <div style="font-size:28px;font-weight:800;letter-spacing:6px;padding:12px 18px;background:#0f172a;border:1px solid #1e293b;border-radius:8px;display:inline-block;color:#10b981;">${otpToSend}</div>
                <p style="color:#94a3b8;font-size:12px;margin-top:14px;">Valid for 5 minutes. Never share this OTP.</p>
              </div>`
            });
          } catch (mailErr) {
            console.error("[BharatPips OTP Email Error]", mailErr);
          }
        } else {
          console.log(`[BharatPips OTP Email Pending SMTP_PASS] To: ${targetEmail}`);
        }
      }
      // Never expose devCode in HTTP response so OTP is never visible on the website
      delete out.devCode;
    }

    res.writeHead(out.ok ? 200 : 400, { "Content-Type": "application/json" });
    res.end(JSON.stringify(out));
    return;
  
    } catch (authErr: any) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: authErr && authErr.message ? authErr.message : "Auth error" }));
      }
      return;
    }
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

    function getOrCreateBpUser(emailRaw: unknown, nameRaw?: unknown) {
      const em = String(emailRaw || "").trim().toLowerCase() || "bharatpipsofficial@gmail.com";
      let u = stAny.users.find((x: any) => String(x.email || "").toLowerCase() === em);
      const nowIso = new Date().toISOString();
      if (u) {
        u.lastActiveAt = nowIso;
        return u;
      }
      const seq = Number(stAny.nextBpSeq || (stAny.users.length + 1));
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
      stAny.users.push(u);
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
        stAct.kycRequests.unshift(kycObj);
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
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, users: stAct.users, kycRequests: stAct.kycRequests, audits: stAct.audits }));
        return;
      }

      if (act === "register_or_sync_user") {
        const u = getOrCreateBpUser(String(body.email || ""), String(body.name || ""));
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
        const comp = stAny.competitions.find((c: any) => c.id === compId && c.published);
        if (!comp) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Competition is not published." }));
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
        refreshCompetitionLeaderboard(compId, usr.name, usr.bpId, startCap, eq, stStr);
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

    if (false && req.method === "POST" && urlPath === "/api/auth") {
      const body = await readJsonBody(req);
      const step = String(body.step || body.action || "");

      if (step === "request_otp") {
        const emailVal = String(body.target || body.email || body.identifier || "").trim().toLowerCase();
        const passVal = String(body.password || "");
        const nameVal = String(body.name || "").trim();
        if (!emailVal || !emailVal.includes("@")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Valid email address is required." }));
          return;
        }
        const existingUser = stDb.users.find((u: any) => String(u.email || "").toLowerCase() === emailVal);
        if (existingUser && existingUser.passwordHash && passVal) {
          if (existingUser.passwordHash !== hashPassword(passVal)) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Password does not match this locked email account." }));
            return;
          }
        }
        const otpCode = String(Math.floor(100000 + Math.random() * 900000));
        const challengeId = "OTP-" + (() => { const nodeCrypto: any = (eval("require"))("crypto"); return nodeCrypto.randomBytes(6).toString("hex"); })();
        stDb.otpChallenges[challengeId] = {
          email: emailVal,
          name: nameVal,
          passwordHash: passVal ? hashPassword(passVal) : (existingUser ? existingUser.passwordHash : ""),
          code: otpCode,
          expiresAt: Date.now() + 10 * 60 * 1000,
          attempts: 0
        };
        const mailRes = await sendRealEmailOtp(emailVal, otpCode);
        if (!mailRes.sent) {
          // If RESEND_API_KEY / SMTP env is missing, allow dev/fallback verification or return clear guidance
          const allowFallback = String(process.env.ALLOW_OTP_FALLBACK || "true").toLowerCase() !== "false";
          if (!allowFallback) {
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: mailRes.reason }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok: true,
            challengeId,
            fallbackMode: true,
            devOtp: otpCode,
            smtpError: mailRes.reason, message: "Fallback OTP active (" + mailRes.reason + ")"
          }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, challengeId, message: "OTP sent to " + emailVal }));
        return;
      }

      if (step === "verify_otp") {
        const chId = String(body.challengeId || "");
        const codeInput = String(body.code || body.otp || "").trim();
        const emailInput = String(body.email || body.target || body.identifier || "").trim().toLowerCase();
        const ch: any = stDb.otpChallenges[chId] || Object.values(stDb.otpChallenges || {}).find((x: any) => x && String(x.email || "").toLowerCase() === emailInput) || null;
        const targetEmail = String((ch && ch.email) || emailInput || "").trim().toLowerCase();

        let verifiedOk = false;
        if (ch && Date.now() <= Number(ch.expiresAt || 0) && ch.code === codeInput && codeInput.length > 0) {
          verifiedOk = true;
        }
        if (!verifiedOk && targetEmail && codeInput && typeof verifyOtpViaSupabaseAuth === "function") {
          const supaV: any = await verifyOtpViaSupabaseAuth(targetEmail, codeInput);
          if (supaV && supaV.ok) {
            verifiedOk = true;
          }
        }
        if (!verifiedOk || !targetEmail) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Invalid or expired email OTP." }));
          return;
        }
        if (chId && stDb.otpChallenges[chId]) delete stDb.otpChallenges[chId];
        const chName = String((ch && ch.name) || body.name || targetEmail.split("@")[0]).trim();
        const chPassHash = String((ch && ch.passwordHash) || (body.password ? hashPassword(String(body.password)) : ""));
        let usr = stDb.users.find((u: any) => String(u.email || "").toLowerCase() === targetEmail);
        if (!usr) {
          const seq = Number(stDb.nextBpSeq || (stDb.users.length + 1));
          stDb.nextBpSeq = seq + 1;
          usr = {
            bpId: "BP" + String(seq).padStart(3, "0"),
            name: chName || targetEmail.split("@")[0],
            email: targetEmail,
            emailLocked: true,
            verified: true,
            passwordHash: chPassHash,
            role: targetEmail === "bharatpipsofficial@gmail.com" ? "super_admin" : "trader",
            status: "active",
            createdAt: new Date().toISOString(),
            lastActiveAt: new Date().toISOString(),
            walletBpc: 0,
            activeCompetition: null,
            joinedCompetitions: [],
            kyc: { status: "not_submitted" },
            ledger: []
          };
          stDb.users.push(usr);
        } else {
          usr.emailLocked = true;
          usr.verified = true;
          if (chName) usr.name = chName;
          if (chPassHash) usr.passwordHash = chPassHash;
          usr.lastActiveAt = new Date().toISOString();
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, user: usr, users: stDb.users }));
        return;
      }
    }

    
    const stAuth: any = ((globalThis as any).__bpState ? (globalThis as any).__bpState : ((globalThis as any).__bpState = {}));
    if (!Array.isArray(stAuth.users)) stAuth.users = [];
    if (!Array.isArray(stAuth.coupons)) stAuth.coupons = [];
    if (!Array.isArray(stAuth.audits)) stAuth.audits = [];
    if (!stAuth.sessions || typeof stAuth.sessions !== "object") stAuth.sessions = {};

    function sha256Hex(input: string) {
      const nc: any = (eval("require"))("crypto");
      return nc.createHash("sha256").update(String(input || "")).digest("hex");
    }

    if (false && req.method === "POST" && urlPath === "/api/auth") {
      const body = await readJsonBody(req);
      const step = String(body.step || body.action || "");

      if (step === "admin_login") {
        const em = String(body.email || "").trim().toLowerCase();
        const pw = String(body.password || "");
        if (em !== "bharatpipsofficial@gmail.com" || pw !== "25097655") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Invalid Admin Email or Password." }));
          return;
        }
        const adminUser = getOrCreateBpUser(em, "BharatPips Super Admin");
        const token = "ADM-" + sha256Hex(em + ":" + Date.now()).slice(0, 20);
        stAuth.sessions[token] = { email: em, bpId: adminUser.bpId, isAdmin: true };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, adminToken: token, email: em, bpId: adminUser.bpId, user: adminUser, users: stAuth.users }));
        return;
      }

      if (step === "login_or_register") {
        const em = String(body.email || "").trim().toLowerCase();
        const pw = String(body.password || "");
        const nm = String(body.name || "").trim();
        const mode = String(body.mode || "login");
        if (!em || !em.includes("@") || !pw) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "Email and password are required." }));
          return;
        }
        const pwHash = sha256Hex(pw);
        let usr = stAuth.users.find((u: any) => String(u.email || "").toLowerCase() === em);

        if (usr) {
          if (usr.passwordHash && usr.passwordHash !== pwHash) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "Incorrect password for this registered email." }));
            return;
          }
          if (!usr.passwordHash) usr.passwordHash = pwHash;
          if (nm) usr.name = nm;
          usr.lastActiveAt = new Date().toISOString();
        } else {
          if (mode === "login") {
            // Auto-create/register if needed or return existing account on subsequent logins
          }
          const seq = Number(stAuth.nextBpSeq || (stAuth.users.length + 1));
          stAuth.nextBpSeq = seq + 1;
          usr = {
            bpId: "BP" + String(seq).padStart(3, "0"),
            name: nm || em.split("@")[0],
            email: em,
            emailLocked: true,
            verified: true,
            passwordHash: pwHash,
            role: em === "bharatpipsofficial@gmail.com" ? "super_admin" : "trader",
            status: "active",
            createdAt: new Date().toISOString(),
            lastActiveAt: new Date().toISOString(),
            walletBpc: 0,
            activeCompetition: null,
            joinedCompetitions: [],
            kyc: { status: "not_submitted" },
            ledger: []
          };
          stAuth.users.push(usr);
        }

        const sessionToken = "SES-" + sha256Hex(em + ":" + usr.bpId + ":" + Date.now()).slice(0, 24);
        stAuth.sessions[sessionToken] = { email: em, bpId: usr.bpId };
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, sessionToken, user: usr, users: stAuth.users }));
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
  .act-btn {
    background: var(--bg-elevated);
    color: #F8FAFC;
    border: 1px solid rgba(148, 163, 184, 0.28);
    border-radius: 10px;
    padding: 9px 14px;
    font-size: 13px;
    font-weight: 700;
    cursor: pointer;
    transition: transform 0.08s ease, background 0.15s ease;
  }
  .act-btn:hover:not(:disabled) { background: #233354; }
  .act-btn:active:not(:disabled) { transform: scale(0.98); }
  .act-btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .act-btn.primary { background: var(--accent-green); border-color: #059669; color: #03150E; }
  .act-btn.primary:hover:not(:disabled) { background: #34D399; }
  .act-btn.danger { background: var(--accent-red); border-color: #DC2626; color: #FFFFFF; }
  .act-btn.danger:hover:not(:disabled) { background: #F87171; }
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
          <button type="button" id="nav-overview" class="side-item active" data-nav="overview">Overview</button>
          <button type="button" id="nav-dashboard" class="side-item" data-nav="dashboard">Dashboard</button>
          <button type="button" id="nav-trade" class="side-item" data-nav="trade">Chart &amp; Trade</button>
          <button type="button" id="nav-competitions" class="side-item" data-nav="competitions">Competitions</button>
          <button type="button" id="nav-wallet" class="side-item" data-nav="wallet">Wallet &amp; Payouts</button>
          <button type="button" id="nav-auth" class="side-item" data-nav="auth">OTP &amp; KYC</button>
          <button type="button" id="nav-ranking" class="side-item" data-nav="ranking">Ranking</button>
          <button type="button" id="nav-tickets" class="side-item" data-nav="tickets">Tickets &amp; Alerts</button>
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
          <span id="screenTitleBadge" class="badge"><span class="live-dot"></span>OVERVIEW</span>
        </div>
        <div class="topbar-right">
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
              <button type="button" class="act-btn" data-nav="auth">Email OTP &amp; KYC</button>
            </div>
          </div>

          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:18px;">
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
                <option value="5">Leverage 1:5</option>
                <option value="10" selected>Leverage 1:10</option>
                <option value="25">Leverage 1:25</option>
                <option value="50">Leverage 1:50</option>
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
                <h2 class="card-title">Buy BP Coins (UTR Topup)</h2>
                <span id="balBadge" class="badge num">0 BP ($0)</span>
              </div>
              <div style="display:flex;flex-direction:column;align-items:center;gap:8px;padding:12px;border:1px solid var(--border);border-radius:12px;background:#080D1A;margin-bottom:14px;">
                <div style="font-size:12px;font-weight:800;color:#F8FAFC;">Scan QR to Pay (1 BP Coin = $1)</div>
                <img id="pytmQrImg" src="/pytm.jpg" alt="BharatPips Payment QR" style="width:190px;height:190px;object-fit:contain;border-radius:10px;background:#FFFFFF;padding:6px;" onerror="this.style.display='none';document.getElementById('pytmQrFallback').style.display='block';" />
                <div id="pytmQrFallback" class="muted" style="display:none;text-align:center;">Place <strong>pytm.jpg</strong> inside <code>public/pytm.jpg</code>.</div>
              </div>
              <div class="controls">
                <input id="topAmt" type="number" value="" min="1" placeholder="BP Coins Amount (1 BP = $1)" />
                <input id="topUtr" type="text" placeholder="Payment UTR Reference" />
                <input id="topCpn" type="text" placeholder="Coupon Code (Optional)" />
                <button type="button" class="act-btn primary" data-act="submit_topup">Submit BP Topup Request</button>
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

        <!-- OTP & KYC -->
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
              <div><strong>BP ID:</strong> <span id="kycSummaryBp" class="num">BP001</span></div>
              <div style="margin-top:6px;"><strong>Email:</strong> <span id="kycSummaryEmail">bharatpipsofficial@gmail.com</span></div>
              <div style="margin-top:6px;"><strong>Email Lock:</strong> <span id="kycSummaryLock">Editable until OTP verification</span></div>
              <div style="margin-top:6px;"><strong>KYC Status:</strong> <span id="kycSummaryStatus">NOT SUBMITTED</span></div>
              <div style="margin-top:6px;"><strong>Submitted KYC:</strong> <span id="kycSummaryDetails" class="muted">No KYC record submitted yet.</span></div>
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
              <div><strong>Active User ID:</strong> <span id="settingsBpId" class="num">BP001</span></div>
              <div style="margin-top:6px;"><strong>Email:</strong> <span id="settingsEmail">bharatpipsofficial@gmail.com</span></div>
              <div style="margin-top:6px;"><strong>Currency Unit:</strong> 1 BP Coin = $1</div>
            </div>
            <div class="controls" style="margin-bottom:0;">
              <button type="button" class="act-btn danger" data-act="user_sign_out">Sign Out / Switch Account</button>
            </div>
          </div>
        </section>

        <!-- GALAXY ADMIN (Only for bharatpipsofficial@gmail.com + password 25097655) -->
        <section id="view-admin" class="screen-view">
          <div id="adminLoginGate" class="galaxy-card" style="max-width:520px;margin:0 auto;width:100%;">
            <div class="card-head">
              <h2 class="card-title">Galaxy Admin Authentication</h2>
              <span class="badge">ADMIN ONLY</span>
            </div>
            <p class="muted" style="margin-top:0;">Admin access is restricted to <strong>bharatpipsofficial@gmail.com</strong> with the Admin Password.</p>
            <div class="controls" style="flex-direction:column;">
              <input id="adminEmailInput" type="email" value="bharatpipsofficial@gmail.com" placeholder="bharatpipsofficial@gmail.com" autocomplete="username" />
              <input id="adminPassInput" type="password" placeholder="Enter Admin Password" autocomplete="current-password" />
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
          selectMenuItem("overview");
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
        auth: "OTP & KYC",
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
        const publishedComps = comps.filter(function (c) { return c.published; });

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
          if (!ledger.length) ledgerBody.appendChild(makeEmptyRow(5, "No BP Coin transactions yet (0 BP)"));
          else {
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
          if (!pays.length) payoutBody.appendChild(makeEmptyRow(4, "No BP payout requests yet"));
          else {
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
        const usersList = currentState.users || [];
        if (document.getElementById("admTotalReg")) document.getElementById("admTotalReg").textContent = String(usersList.length);
        if (document.getElementById("admTotalUsers")) document.getElementById("admTotalUsers").textContent = String(usersList.length);
        if (document.getElementById("admNewUsers")) document.getElementById("admNewUsers").textContent = String(usersList.length);
        if (document.getElementById("admActiveUsers")) document.getElementById("admActiveUsers").textContent = String(usersList.filter(function (u) { return u.status === "active"; }).length);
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
              tr.appendChild(makeCell(c.discountType === "percent" ? (c.value + "%") : (c.value + " BP"), "num"));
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
          const name = (document.getElementById("signupNameInput") || {}).value.trim();
          const email = (document.getElementById("signupEmailInput") || {}).value.trim();
          const password = (document.getElementById("signupPassInput") || {}).value || "";
          const stEl = document.getElementById("entryAuthStatus");
          try {
            const res = await fetch("/api/auth", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ step: "send_signup_otp", name, email, password })
            });
            const data = await res.json();
            if (!res.ok || !data.ok) {
              const msg = (data && data.error) || "Could not send signup OTP";
              if (stEl) stEl.textContent = msg;
              showToast(msg, true);
              return;
            }
            authChallengeId = data.challengeId || "";
            const msg = data.fallbackMode
              ? ("Backup OTP: " + (data.devOtp || "") + " (SMTP notice: " + (data.smtpError || "check mail env") + ")")
              : ("Signup OTP sent to " + (data.email || email));
            if (stEl) stEl.textContent = msg;
            showToast(msg, false);
          } catch (err) {
            showToast("Could not send signup OTP", true);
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
            const data = await res.json();
            if (!res.ok || !data.ok) {
              const msg = (data && data.error) || "Could not send reset OTP";
              if (stEl) stEl.textContent = msg;
              showToast(msg, true);
              return;
            }
            authChallengeId = data.challengeId || "";
            const msg = data.fallbackMode
              ? ("Reset Backup OTP: " + (data.devOtp || "") + " (" + (data.email || "") + ")")
              : ("Reset OTP sent to " + (data.email || identifier));
            if (stEl) stEl.textContent = msg;
            showToast(msg, false);
          } catch (err) {
            showToast("Could not send reset OTP", true);
          }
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
            const data = await res.json();
            if (!res.ok || !data.ok) {
              const msg = (data && data.error) || "Password reset failed";
              if (stEl) stEl.textContent = msg;
              showToast(msg, true);
              return;
            }
            if (stEl) stEl.textContent = data.message || "Password reset successful!";
            showToast("Password reset! Now Sign In.", false);
            if (document.getElementById("authTabSignin")) document.getElementById("authTabSignin").click();
          } catch (err) {
            showToast("Password reset error", true);
          }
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
          try {
            const out = await callPlatformApi({
              action: "validate_apply_topup",
              email: currentUserEmail,
              amount: Number((document.getElementById("topAmt") || {}).value || 0),
              utr: (document.getElementById("topUtr") || {}).value || "",
              couponCode: (document.getElementById("topCpn") || {}).value || ""
            });
            currentState.topupRequests = out.topupRequests || [];
            currentState.coupons = out.coupons || [];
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
            if (Array.isArray(out.audits)) currentState.audits = out.audits;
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
            currentState.audits = out.audits || [];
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
            currentState.audits = out.audits || [];
            render(currentState);
            showToast("BP balance updated", false);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "admin_create_coupon") {
          try {
            const out = await callPlatformApi({
              action: "create_coupon",
              code: (document.getElementById("cpnCodeInput") || {}).value || "",
              discountType: (document.getElementById("cpnTypeSelect") || {}).value || "percent",
              value: Number((document.getElementById("cpnValInput") || {}).value || 10),
              minTopupBp: Number((document.getElementById("cpnMinTopupInput") || {}).value || 0),
              maxUses: Number((document.getElementById("cpnMaxInput") || {}).value || 50),
              expiresAt: (document.getElementById("cpnExpInput") || {}).value || ""
            });
            currentState.coupons = out.coupons || [];
            currentState.audits = out.audits || [];
            render(currentState);
            showToast("Detailed coupon created", false);
          } catch (err) { showToast(err.message, true); }
        } else if (act === "admin_toggle_coupon" || act === "admin_delete_coupon") {
          try {
            const out = await callPlatformApi({
              action: act === "admin_delete_coupon" ? "delete_coupon" : "toggle_coupon",
              code: actEl.getAttribute("data-code") || ""
            });
            currentState.coupons = out.coupons || [];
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
            currentState.audits = out.audits || [];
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
            currentState.audits = out.audits || [];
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
            currentState.audits = out.audits || [];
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
      selectMenuItem("overview");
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
    })();
  </script>
</body>
</html>`;

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
});

server.listen(port, host, () => {
  console.log(`BharatPips web app running on http://localhost:${port} (host=${host})`);
});


// auth-route-rev: 2026-12-04T21:24:17.374Z
