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
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      try {
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch {
        resolve({});
      }
    });
  });
}

const authStore = createAuthSessionStore();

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

  if (urlPath === "/api/auth" && req.method === "POST") {
    const body = await readJsonBody(req);
    const out = handleAuthAction(authStore, body);
    res.writeHead(out.ok ? 200 : 400, { "Content-Type": "application/json" });
    res.end(JSON.stringify(out));
    return;
  }
  if (urlPath === "/api/state" && req.method === "GET") {
    const state = loadState();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(buildViewPayload(state)));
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
  <meta name="theme-color" content="#070A0F" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-title" content="BharatPips" />
  <title>BharatPips — Trading App</title>
  <link rel="manifest" href="data:application/manifest+json,%7B%22name%22%3A%22BharatPips%20Trading%22%2C%22short_name%22%3A%22BharatPips%22%2C%22start_url%22%3A%22%2F%22%2C%22display%22%3A%22standalone%22%2C%22background_color%22%3A%22%23070A0F%22%2C%22theme_color%22%3A%22%2310B981%22%7D" />
  <style>
    :root {
      --bg: #070A0F;
      --surface: #0E141E;
      --surface-2: #151E2C;
      --border: #1F2A3D;
      --text: #F8FAFC;
      --muted: #94A3B8;
      --emerald: #10B981;
      --crimson: #EF4444;
      --amber: #F59E0B;
      --cyan: #38BDF8;
      --galaxy: #070B1A;
    }
    * { box-sizing: border-box; }
    @keyframes fadeSlideUp {
      from { opacity: 0; transform: translateY(10px); }
      to { opacity: 1; transform: translateY(0); }
    }
    @keyframes pulseDot {
      0%, 100% { transform: scale(1); opacity: 1; }
      50% { transform: scale(1.35); opacity: 0.55; }
    }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background:
        radial-gradient(circle at 12% 0%, rgba(16, 185, 129, 0.09), transparent 36%),
        radial-gradient(circle at 88% 8%, rgba(56, 189, 248, 0.09), transparent 38%),
        var(--bg);
      color: var(--text);
      min-height: 100vh;
      padding-bottom: 76px;
      -webkit-tap-highlight-color: transparent;
    }
    .header {
      position: sticky;
      top: 0;
      z-index: 40;
      background: rgba(7, 10, 15, 0.92);
      backdrop-filter: blur(14px);
      border-bottom: 1px solid var(--border);
      padding: 10px 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .brand { display: flex; align-items: center; gap: 10px; position: relative; }
    .logo-trigger {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: linear-gradient(135deg, #131D2D 0%, #1C2A3E 100%);
      border: 1px solid #334866;
      border-radius: 12px;
      padding: 7px 12px;
      color: #F8FAFC;
      font-weight: 800;
      font-size: 14px;
    }
    .logo-trigger:hover {
      border-color: var(--cyan);
      box-shadow: 0 0 18px rgba(56, 189, 248, 0.25);
    }
    .logo-trigger img { height: 24px; width: auto; display: block; }
    .logo-menu {
      display: none;
      position: absolute;
      top: 48px;
      left: 0;
      z-index: 70;
      min-width: 240px;
      background: #0D131D;
      border: 1px solid #334866;
      border-radius: 14px;
      padding: 8px;
      box-shadow: 0 20px 44px rgba(0, 0, 0, 0.72);
      animation: fadeSlideUp 160ms ease;
    }
    .logo-menu button {
      display: flex;
      justify-content: space-between;
      align-items: center;
      width: 100%;
      text-align: left;
      margin-bottom: 6px;
      background: #141E2E;
    }
    .logo-menu button:last-child { margin-bottom: 0; }
    .logo-menu button.active-item {
      border-color: var(--emerald);
      background: rgba(16, 185, 129, 0.14);
    }
    .header-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    button {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 9px 13px;
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
      transition: transform 140ms ease, border-color 140ms ease, background 140ms ease, box-shadow 140ms ease;
    }
    button:hover { border-color: var(--cyan); transform: translateY(-1px); }
    button:active { transform: scale(0.97); }
    button.primary {
      background: linear-gradient(135deg, #10B981 0%, #059669 100%);
      color: #03150E;
      border-color: #10B981;
    }
    button.danger {
      background: linear-gradient(135deg, #EF4444 0%, #DC2626 100%);
      color: #FFFFFF;
      border-color: #EF4444;
    }
    button.galaxy-btn {
      background: linear-gradient(135deg, #4338CA 0%, #1E1B4B 100%);
      border-color: #818CF8;
      color: #EEF2FF;
    }
    .container { max-width: 1120px; margin: 0 auto; padding: 16px; display: grid; gap: 16px; }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }
    @media (min-width: 820px) {
      .kpi-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    }
    .kpi-card {
      background: linear-gradient(180deg, rgba(21, 30, 44, 0.92) 0%, rgba(14, 20, 30, 0.96) 100%);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 12px 14px;
      animation: fadeSlideUp 240ms ease both;
    }
    .kpi-val { font-size: 19px; font-weight: 800; margin-top: 4px; }
    .single-grid { display: grid; grid-template-columns: 1fr; gap: 16px; }
    @media (min-width: 920px) {
      .single-grid.two-col { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .card {
      background: linear-gradient(180deg, rgba(16, 23, 35, 0.96) 0%, rgba(11, 16, 25, 0.99) 100%);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 16px;
      min-width: 0;
      animation: fadeSlideUp 260ms ease both;
    }
    .galaxy-card {
      background: radial-gradient(circle at top right, #231F5E 0%, var(--galaxy) 72%);
      border: 1px solid #3730A3;
      border-radius: 16px;
      padding: 16px;
      min-width: 0;
      animation: fadeSlideUp 260ms ease both;
    }
    .card-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 12px; }
    .card-title { margin: 0; font-size: 16px; font-weight: 800; }
    .num { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-variant-numeric: tabular-nums; }
    .muted { color: var(--muted); font-size: 13px; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      font-size: 12px;
      font-weight: 700;
      white-space: nowrap;
    }
    .live-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--emerald);
      display: inline-block;
      animation: pulseDot 1.6s infinite;
    }
    .controls { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
    input, select {
      background: #080C12;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 9px 11px;
      font-size: 13px;
      min-width: 0;
      flex: 1 1 120px;
    }
    .table-wrap { width: 100%; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid var(--border); white-space: nowrap; }
    th { color: var(--muted); font-weight: 700; }
    .toast {
      display: none;
      padding: 11px 14px;
      border-radius: 12px;
      font-size: 13px;
      font-weight: 700;
      background: var(--surface-2);
      border: 1px solid var(--emerald);
    }
    .comp-box {
      background: rgba(15, 23, 42, 0.78);
      border: 1px solid #26364E;
      border-radius: 12px;
      padding: 12px;
      margin-bottom: 12px;
      line-height: 1.55;
    }
    .app-bottom-nav {
      position: fixed;
      bottom: 0;
      left: 0;
      right: 0;
      z-index: 40;
      background: rgba(7, 10, 15, 0.94);
      backdrop-filter: blur(14px);
      border-top: 1px solid var(--border);
      display: grid;
      grid-template-columns: repeat(5, 1fr);
      gap: 4px;
      padding: 6px 8px;
    }
    .app-bottom-nav button {
      padding: 7px 4px;
      font-size: 11px;
      border-radius: 9px;
      background: transparent;
      border-color: transparent;
    }
    .app-bottom-nav button.active-tab {
      background: rgba(16, 185, 129, 0.16);
      border-color: var(--emerald);
      color: #6EE7B7;
    }
  </style>
</head>
<body>
  <header class="header">
    <div class="brand">
      <button type="button" id="logoBtn" class="logo-trigger" onclick="toggleLogoMenu(event)">
        <img src="/logo.png" alt="BharatPips" onerror="this.style.display='none'" />
        <span>BharatPips &#9662;</span>
      </button>
      <div id="logoMenu" class="logo-menu">
        <button type="button" id="menu-dashboard" class="active-item" onclick="openAppScreen('dashboard')"><span>Dashboard</span><span>App Home</span></button>
        <button type="button" id="menu-trade" onclick="openAppScreen('trade')"><span>Chart &amp; Trade</span><span>BTCUSD</span></button>
        <button type="button" id="menu-competition" onclick="openAppScreen('competition')"><span>Competition</span><span>Cup &amp; Rules</span></button>
        <button type="button" id="menu-wallet" onclick="openAppScreen('wallet')"><span>Wallet &amp; OTP</span><span>BPC &amp; Auth</span></button>
        <button type="button" id="menu-settings" onclick="openAppScreen('settings')"><span>Settings</span><span>Alerts &amp; Help</span></button>
        <button type="button" id="menu-admin" class="galaxy-btn" onclick="openAppScreen('admin')"><span>Galaxy Admin</span><span>Risk &amp; UTR</span></button>
      </div>
      <span id="modeLabel" class="badge"><span class="live-dot"></span>DASHBOARD</span>
    </div>
    <div class="header-right">
      <span id="notifBadge" class="badge">0 Unread</span>
      <button type="button" class="galaxy-btn" onclick="openAppScreen('admin')">Admin</button>
    </div>
  </header>

  <main class="container">
    <div id="toast" class="toast"></div>

    <div id="kpiBar" class="kpi-grid">
      <div class="kpi-card">
        <div class="muted">Wallet Balance</div>
        <div id="kpiWallet" class="kpi-val num">2,500 BPC</div>
      </div>
      <div class="kpi-card">
        <div class="muted">Account Equity</div>
        <div id="kpiEquity" class="kpi-val num">$100,000</div>
      </div>
      <div class="kpi-card">
        <div class="muted">BTCUSD Live</div>
        <div id="kpiBtc" class="kpi-val num" style="color:#10B981;">$95,000</div>
      </div>
      <div class="kpi-card">
        <div class="muted">Open Positions</div>
        <div id="kpiPos" class="kpi-val num">0</div>
      </div>
    </div>

    <!-- Screen 1: App Dashboard -->
    <section id="screen-dashboard" class="single-grid two-col">
      <div class="card">
        <div class="card-head">
          <h2 class="card-title">Quick App Launchpad</h2>
          <span class="badge">TAP LOGO OR MODULE</span>
        </div>
        <p class="muted">Tap <b>BharatPips &#9662;</b> top-left or any module below to open that dedicated app view.</p>
        <div class="controls">
          <button type="button" class="primary" onclick="openAppScreen('trade')">Open Chart &amp; Trade</button>
          <button type="button" onclick="openAppScreen('competition')">Open Competition</button>
          <button type="button" onclick="openAppScreen('wallet')">Wallet &amp; OTP</button>
          <button type="button" onclick="openAppScreen('settings')">Settings &amp; Help</button>
        </div>
        <div id="dashSummary" class="comp-box muted">Loading live app status...</div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2 class="card-title">Live Leaderboard</h2>
          <span class="badge"><span class="live-dot"></span>LIVE</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Rank</th><th>Trader</th><th>Return %</th><th>Max DD %</th><th>State</th></tr></thead>
            <tbody id="lbRows"></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- Screen 2: Chart & Trade -->
    <section id="screen-trade" class="single-grid" style="display:none;">
      <div class="card">
        <div class="card-head">
          <h2 class="card-title">BTCUSD Live Chart &amp; Execution</h2>
          <span id="btcBadge" class="badge num" style="color:#10B981;">$95,000</span>
        </div>
        <div class="controls">
          <button type="button" onclick="sendAction({ action: 'move_price', delta: 1500 })">+$1,500</button>
          <button type="button" onclick="sendAction({ action: 'move_price', delta: -1500 })">-$1,500</button>
          <button type="button" onclick="sendAction({ action: 'move_price', delta: -4500 })">-$4,500</button>
          <button type="button" class="primary" onclick="simulateLiveTick()">Pulse Live Tick</button>
        </div>
        <div style="margin-bottom:12px;">
          <canvas id="btcChart" height="190" style="width:100%;background:#06090E;border:1px solid #1E293B;border-radius:12px;display:block;"></canvas>
        </div>
        <div class="controls">
          <select id="levSelect">
            <option value="1">1:1</option>
            <option value="10" selected>1:10</option>
            <option value="50">1:50</option>
            <option value="100">1:100</option>
          </select>
          <input id="qtyInput" type="number" value="1" min="1" step="1" placeholder="Qty" />
          <button type="button" class="primary" onclick="openTrade('buy')">BUY</button>
          <button type="button" class="danger" onclick="openTrade('sell')">SELL</button>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Trade</th><th>Side</th><th>Lev</th><th>Entry</th><th>P&amp;L</th><th>Status</th></tr></thead>
            <tbody id="posRows"></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- Screen 3: Competition -->
    <section id="screen-competition" class="single-grid" style="display:none;">
      <div class="card">
        <div class="card-head">
          <h2 class="card-title">Competition &amp; Funded Rules</h2>
          <span id="compStatusBadge" class="badge">UPCOMING</span>
        </div>
        <div id="compSummary" class="comp-box muted"></div>
        <div class="controls">
          <button type="button" class="primary" onclick="sendAction({ action: 'join_competition' })">Join Competition</button>
          <button type="button" onclick="openAppScreen('trade')">Go to Chart</button>
        </div>
        <div id="accountSummary" class="muted"></div>
      </div>
    </section>

    <!-- Screen 4: Wallet & OTP -->
    <section id="screen-wallet" class="single-grid two-col" style="display:none;">
      <div class="card">
        <div class="card-head">
          <h2 class="card-title">Auth &amp; OTP Session</h2>
          <span class="badge" id="authBadge">GUEST / LOCAL</span>
        </div>
        <div class="controls">
          <input id="authTarget" type="text" placeholder="Phone (+91...) or email" />
          <button type="button" class="primary" onclick="requestOtp()">Send OTP</button>
          <input id="authOtp" type="text" placeholder="Enter OTP" />
          <button type="button" class="primary" onclick="verifyOtp()">Verify OTP</button>
        </div>
        <div id="authStatus" class="muted" style="margin-top:8px;">Ready for OTP sign-in via /api/auth.</div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2 class="card-title">BPC Wallet &amp; UTR Topup</h2>
          <span id="balBadge" class="badge num">2500 BPC</span>
        </div>
        <p class="muted">Enter UTR &amp; amount (optional coupon: <b>BHARAT20</b>).</p>
        <div class="controls">
          <input id="topAmt" type="number" value="1000" min="1" placeholder="Amount (BPC)" />
          <input id="topUtr" type="text" placeholder="UTR Reference" />
          <input id="topCpn" type="text" placeholder="Coupon code" />
          <button type="button" class="primary" onclick="submitTopup()">Add Funds</button>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Type</th><th>Dir</th><th>Amount</th><th>Balance</th><th>Note</th></tr></thead>
            <tbody id="ledgerRows"></tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- Screen 5: Settings, Tickets & Alerts -->
    <section id="screen-settings" class="single-grid two-col" style="display:none;">
      <div class="card">
        <div class="card-head">
          <h2 class="card-title">App Settings &amp; Support Tickets</h2>
          <span class="badge">HELPDESK</span>
        </div>
        <div class="comp-box muted">
          <div><b>App Mode:</b> Mobile-First PWA Terminal (Play Store TWA ready)</div>
          <div><b>Chart Engine:</b> Real-time BTCUSD Canvas + Tick Controls</div>
        </div>
        <div class="controls">
          <input id="tktSubj" type="text" placeholder="Subject" />
          <input id="tktMsg" type="text" placeholder="Describe issue..." />
          <button type="button" class="primary" onclick="createTicket()">Raise Ticket</button>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>ID</th><th>Subject</th><th>Status</th><th>Note</th></tr></thead>
            <tbody id="ticketRows"></tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2 class="card-title">Notifications</h2>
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

    <!-- Screen 6: Galaxy Admin -->
    <section id="screen-admin" class="single-grid two-col" style="display:none;">
      <div class="galaxy-card">
        <div class="card-head">
          <h2 class="card-title">UTR Topup Approvals</h2>
          <span class="badge">ADMIN</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>ID</th><th>UTR</th><th>Amount</th><th>Dup</th><th>Status</th><th>Action</th></tr></thead>
            <tbody id="adminTopupRows"></tbody>
          </table>
        </div>
      </div>

      <div class="galaxy-card">
        <div class="card-head">
          <h2 class="card-title">Cash-In / Cash-Out &amp; Audit</h2>
          <span class="badge">SUPER ADMIN</span>
        </div>
        <div class="controls">
          <input id="cashAmt" type="number" value="500" min="1" placeholder="BPC Amount" />
          <input id="cashReason" type="text" value="Manual BPC adjustment" placeholder="Mandatory reason" />
          <button type="button" class="primary" onclick="cashMove('in')">Cash In</button>
          <button type="button" class="danger" onclick="cashMove('out')">Cash Out</button>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Action</th><th>Reason</th></tr></thead>
            <tbody id="auditRows"></tbody>
          </table>
        </div>
      </div>

      <div class="galaxy-card">
        <div class="card-head">
          <h2 class="card-title">Fraud Flags</h2>
          <span class="badge">RISK</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Category</th><th>Severity</th><th>Detail</th><th>Status</th><th>Action</th></tr></thead>
            <tbody id="fraudRows"></tbody>
          </table>
        </div>
      </div>

      <div class="galaxy-card">
        <div class="card-head">
          <h2 class="card-title">Admin Ticket Queue</h2>
          <span class="badge">SUPPORT</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>ID</th><th>Subject</th><th>Status</th><th>Action</th></tr></thead>
            <tbody id="adminTicketRows"></tbody>
          </table>
        </div>
      </div>
    </section>
  </main>

  <nav class="app-bottom-nav" aria-label="App Navigation">
    <button type="button" id="bnav-dashboard" class="active-tab" onclick="openAppScreen('dashboard')">Home</button>
    <button type="button" id="bnav-trade" onclick="openAppScreen('trade')">Chart</button>
    <button type="button" id="bnav-competition" onclick="openAppScreen('competition')">Contest</button>
    <button type="button" id="bnav-wallet" onclick="openAppScreen('wallet')">Wallet</button>
    <button type="button" id="bnav-settings" onclick="openAppScreen('settings')">Settings</button>
  </nav>

  <script>
    let authChallengeId = "";
    let lastPrice = 95000;
    let currentState = null;
    const priceHistory = [94420, 94680, 94510, 94890, 95120, 94940, 95240, 95060, 95290, 95000];

    const fallbackState = {
      btcPrice: 95000,
      unreadNotifications: 1,
      wallet: {
        balanceBpc: 2500,
        ledger: [
          { type: "topup_credit", direction: "credit", amount: 2500, balanceAfter: 2500, note: "Starting BPC wallet balance" }
        ]
      },
      competition: {
        name: "BharatPips BTC Pro Cup",
        entryPrice: 500,
        startingBalance: 100000,
        status: "upcoming",
        rules: { dailyDdPct: 5, maxDdPct: 10, profitTargetPct: 10, durationDays: 7 }
      },
      tradingAccount: null,
      positions: [],
      leaderboard: [
        { rank: 1, displayName: "Aarav FX", pnlPct: 4.5, maxDrawdownPctUsed: 1.1, state: "active" }
      ],
      tickets: [],
      notifications: [
        { id: "notif_init", title: "Welcome to BharatPips", body: "Tap BharatPips logo to switch screens like a mobile app.", read: false }
      ],
      topupRequests: [],
      audits: [],
      fraudFlags: []
    };

    function showToast(msg, isError) {
      const el = document.getElementById("toast");
      if (!el) return;
      el.style.display = "block";
      el.style.borderColor = isError ? "#EF4444" : "#10B981";
      el.textContent = msg;
    }

    function toggleLogoMenu(ev) {
      if (ev) ev.stopPropagation();
      const m = document.getElementById("logoMenu");
      if (!m) return;
      m.style.display = (m.style.display === "block") ? "none" : "block";
    }

    document.addEventListener("click", (e) => {
      const m = document.getElementById("logoMenu");
      const brand = document.querySelector(".brand");
      if (m && brand && !brand.contains(e.target)) {
        m.style.display = "none";
      }
    });

    function openAppScreen(screen) {
      const screens = ["dashboard", "trade", "competition", "wallet", "settings", "admin"];
      screens.forEach((s) => {
        const el = document.getElementById("screen-" + s);
        if (el) el.style.display = (s === screen) ? "grid" : "none";
        const menuBtn = document.getElementById("menu-" + s);
        if (menuBtn) {
          if (s === screen) menuBtn.classList.add("active-item");
          else menuBtn.classList.remove("active-item");
        }
        const bnavBtn = document.getElementById("bnav-" + s);
        if (bnavBtn) {
          if (s === screen) bnavBtn.classList.add("active-tab");
          else bnavBtn.classList.remove("active-tab");
        }
      });
      const m = document.getElementById("logoMenu");
      if (m) m.style.display = "none";

      const modeEl = document.getElementById("modeLabel");
      const labels = {
        dashboard: "DASHBOARD",
        trade: "CHART & TRADE",
        competition: "COMPETITION",
        wallet: "WALLET & OTP",
        settings: "SETTINGS",
        admin: "GALAXY ADMIN"
      };
      if (modeEl) modeEl.innerHTML = '<span class="live-dot"></span>' + (labels[screen] || "DASHBOARD");
      setTimeout(() => drawBtcChart((currentState && currentState.btcPrice) || lastPrice), 30);
    }

    function simulateLiveTick() {
      const base = (currentState && Number(currentState.btcPrice)) || lastPrice || 95000;
      const swing = Math.round((Math.random() - 0.48) * 650);
      drawBtcChart(base + swing);
      showToast("Live tick: $" + (base + swing).toLocaleString(), false);
    }

    async function sendAction(payload) {
      try {
        const res = await fetch("/api/action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok || (!data.ok && data.error)) {
          showToast(data.error || "Action failed", true);
        } else if (payload.action) {
          showToast("Updated: " + payload.action, false);
        }
        if (data.state) render(data.state);
      } catch (err) {
        showToast("Network error while sending action", true);
      }
    }

    function submitTopup() {
      sendAction({
        action: "submit_topup",
        amount: Number(document.getElementById("topAmt").value || 1000),
        utr: document.getElementById("topUtr").value,
        couponCode: document.getElementById("topCpn").value
      });
    }

    function openTrade(side) {
      sendAction({
        action: "open_trade",
        side,
        leverage: Number(document.getElementById("levSelect").value),
        qty: Number(document.getElementById("qtyInput").value || 1)
      });
    }

    function cashMove(kind) {
      sendAction({
        action: "admin_cash",
        kind,
        amount: Number(document.getElementById("cashAmt").value || 500),
        reason: document.getElementById("cashReason").value
      });
    }

    function createTicket() {
      sendAction({
        action: "create_ticket",
        subject: document.getElementById("tktSubj").value,
        message: document.getElementById("tktMsg").value
      });
    }

    async function requestOtp() {
      const target = document.getElementById("authTarget").value.trim();
      try {
        const res = await fetch("/api/auth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "request_otp", channel: "sms", target })
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          showToast(data.error || "OTP request failed", true);
          return;
        }
        authChallengeId = data.challengeId || data.id || "";
        document.getElementById("authStatus").textContent =
          "OTP sent" + (data.devCode ? " (dev code: " + data.devCode + ")" : "") +
          (authChallengeId ? " • challenge: " + authChallengeId : "");
        showToast("OTP requested", false);
      } catch (err) {
        showToast("OTP request network error", true);
      }
    }

    async function verifyOtp() {
      const code = document.getElementById("authOtp").value.trim();
      try {
        const res = await fetch("/api/auth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "verify_otp", challengeId: authChallengeId, code })
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
          showToast(data.error || "OTP verify failed", true);
          return;
        }
        document.getElementById("authBadge").textContent = "VERIFIED";
        document.getElementById("authStatus").textContent = "Signed in (" + (data.role || "trader") + ")";
        showToast("OTP verified", false);
      } catch (err) {
        showToast("OTP verify network error", true);
      }
    }

    function drawBtcChart(price) {
      const canvas = document.getElementById("btcChart");
      if (!canvas) return;
      const p = Number(price || 95000);
      if (priceHistory[priceHistory.length - 1] !== p) {
        priceHistory.push(p);
        if (priceHistory.length > 36) priceHistory.shift();
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const rect = canvas.getBoundingClientRect();
      const w = canvas.width = Math.max(320, Math.floor(rect.width || canvas.clientWidth || 520));
      const h = canvas.height = 190;

      ctx.clearRect(0, 0, w, h);

      ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
      ctx.lineWidth = 1;
      for (let g = 1; g <= 3; g++) {
        const gy = Math.floor((h * g) / 4);
        ctx.beginPath();
        ctx.moveTo(10, gy);
        ctx.lineTo(w - 10, gy);
        ctx.stroke();
      }

      const minP = Math.min(...priceHistory) - 200;
      const maxP = Math.max(...priceHistory) + 200;
      const span = Math.max(1, maxP - minP);
      const isUp = priceHistory.length < 2 || priceHistory[priceHistory.length - 1] >= priceHistory[priceHistory.length - 2];
      const strokeColor = isUp ? "#10B981" : "#EF4444";

      const pts = priceHistory.map((val, i) => {
        const x = priceHistory.length === 1 ? w / 2 : (i / (priceHistory.length - 1)) * (w - 32) + 16;
        const y = h - 22 - ((val - minP) / span) * (h - 46);
        return { x, y, val };
      });

      const grad = ctx.createLinearGradient(0, 20, 0, h);
      grad.addColorStop(0, isUp ? "rgba(16, 185, 129, 0.28)" : "rgba(239, 68, 68, 0.28)");
      grad.addColorStop(1, "rgba(6, 9, 14, 0.0)");

      ctx.beginPath();
      pts.forEach((pt, i) => {
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      });
      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 2.5;
      ctx.stroke();

      ctx.lineTo(pts[pts.length - 1].x, h - 12);
      ctx.lineTo(pts[0].x, h - 12);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      const lastPt = pts[pts.length - 1];
      ctx.beginPath();
      ctx.arc(lastPt.x, lastPt.y, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = strokeColor;
      ctx.fill();

      ctx.fillStyle = "#E2E8F0";
      ctx.font = "bold 12px monospace";
      ctx.fillText("BTCUSD $" + p.toLocaleString() + " • " + priceHistory.length + " ticks", 14, 18);
    }

    function render(s) {
      const state = s || fallbackState;
      currentState = state;
      const btc = Number(state.btcPrice || 95000);
      lastPrice = btc;

      drawBtcChart(btc);

      const walletBal = (state.wallet && state.wallet.balanceBpc != null) ? state.wallet.balanceBpc : 0;
      const equityText = state.tradingAccount ? ("$" + Number(state.tradingAccount.equity).toLocaleString()) : "$100,000";
      const openCount = String((state.positions || []).filter(p => p.status === "open").length);

      if (document.getElementById("kpiWallet")) document.getElementById("kpiWallet").textContent = walletBal + " BPC";
      if (document.getElementById("kpiEquity")) document.getElementById("kpiEquity").textContent = equityText;
      if (document.getElementById("kpiBtc")) document.getElementById("kpiBtc").textContent = "$" + btc.toLocaleString();
      if (document.getElementById("kpiPos")) document.getElementById("kpiPos").textContent = openCount;
      if (document.getElementById("balBadge")) document.getElementById("balBadge").textContent = walletBal + " BPC";
      if (document.getElementById("btcBadge")) document.getElementById("btcBadge").textContent = "$" + btc.toLocaleString();
      if (document.getElementById("compStatusBadge")) {
        document.getElementById("compStatusBadge").textContent = String((state.competition && state.competition.status) || "UPCOMING").toUpperCase();
      }
      if (document.getElementById("notifBadge")) {
        document.getElementById("notifBadge").textContent = (state.unreadNotifications || 0) + " Unread";
      }

      const comp = state.competition || fallbackState.competition;
      const rules = comp.rules || {};
      if (document.getElementById("dashSummary")) {
        document.getElementById("dashSummary").innerHTML =
          "<div><b>Active Cup:</b> " + (comp.name || "BharatPips BTC Pro Cup") + "</div>" +
          "<div style='margin-top:4px;'><b>Wallet:</b> " + walletBal + " BPC • <b>BTCUSD:</b> $" + btc.toLocaleString() + "</div>" +
          "<div style='margin-top:4px;'><b>Rules:</b> Daily DD " + (rules.dailyDdPct ?? 5) + "% • Max DD " + (rules.maxDdPct ?? 10) + "% • Target " + (rules.profitTargetPct ?? 10) + "%</div>";
      }

      if (document.getElementById("compSummary")) {
        document.getElementById("compSummary").innerHTML =
          "<div><b>" + (comp.name || "BharatPips BTC Pro Cup") + "</b></div>" +
          "<div style='margin-top:4px;'>Entry: <span class='num'><b>" + (comp.entryPrice ?? 500) + " BPC</b></span> • Start Capital: <span class='num'><b>$" + Number(comp.startingBalance ?? 100000).toLocaleString() + "</b></span></div>" +
          "<div style='margin-top:4px;'>Daily DD: <b>" + (rules.dailyDdPct ?? 5) + "%</b> • Max DD: <b>" + (rules.maxDdPct ?? 10) + "%</b> • Target: <b>" + (rules.profitTargetPct ?? 10) + "%</b></div>";
      }

      if (document.getElementById("accountSummary")) {
        document.getElementById("accountSummary").innerHTML = state.tradingAccount
          ? "<span class='badge'>" + String(state.tradingAccount.state).toUpperCase() + "</span> " +
            "<span class='num'>Equity: " + state.tradingAccount.equity + "</span> • " +
            "<span class='num'>Balance: " + state.tradingAccount.balance + "</span>"
          : "Tap <b>Join Competition</b> to activate your tournament trading account.";
      }

      const ledger = (state.wallet && state.wallet.ledger) || [];
      document.getElementById("ledgerRows").innerHTML = ledger.map(e =>
        "<tr><td>" + e.type + "</td><td>" + e.direction + "</td><td class='num'>" + e.amount + "</td><td class='num'>" + e.balanceAfter + "</td><td class='muted'>" + (e.note || "") + "</td></tr>"
      ).join("") || "<tr><td colspan='5' class='muted'>No wallet entries yet</td></tr>";

      const positions = state.positions || [];
      document.getElementById("posRows").innerHTML = positions.map(p =>
        "<tr><td class='num'>" + p.id + "</td><td>" + String(p.side || "").toUpperCase() + "</td><td class='num'>1:" + p.leverage +
        "</td><td class='num'>" + p.entryPrice + "</td><td class='num'>" + (p.pnl ?? "open") +
        "</td><td>" + (p.status === "open"
          ? "<button type='button' onclick=\"sendAction({action:'close_trade',tradeId:'" + p.id + "'})\">Close</button>"
          : p.status) + "</td></tr>"
      ).join("") || "<tr><td colspan='6' class='muted'>No open trades yet</td></tr>";

      const lb = state.leaderboard || [];
      document.getElementById("lbRows").innerHTML = lb.map(r =>
        "<tr><td class='num'>#" + r.rank + "</td><td>" + r.displayName +
        "</td><td class='num'>" + Number(r.pnlPct).toFixed(2) + "%</td><td class='num'>" +
        Number(r.maxDrawdownPctUsed).toFixed(2) + "%</td><td>" + r.state + "</td></tr>"
      ).join("");

      const tickets = state.tickets || [];
      document.getElementById("ticketRows").innerHTML = tickets.map(t =>
        "<tr><td class='num'>" + t.id + "</td><td>" + t.subject + "</td><td>" + t.status + "</td><td class='muted'>" + (t.adminNote || "") + "</td></tr>"
      ).join("") || "<tr><td colspan='4' class='muted'>No support tickets yet</td></tr>";

      const notifs = state.notifications || [];
      document.getElementById("notifRows").innerHTML = notifs.map(n =>
        "<tr><td><b>" + n.title + "</b></td><td class='muted'>" + n.body + "</td><td>" +
        (n.read ? "Read" : "<button type='button' onclick=\"sendAction({action:'mark_notif_read',notificationId:'" + n.id + "'})\">Mark Read</button>") +
        "</td></tr>"
      ).join("");

      const topups = state.topupRequests || [];
      document.getElementById("adminTopupRows").innerHTML = topups.map(t =>
        "<tr><td class='num'>" + t.id + "</td><td class='num'>" + t.utr +
        "</td><td class='num'>" + t.claimedAmount + "</td><td>" + (t.duplicateFlag ? "YES" : "No") +
        "</td><td>" + t.status + "</td><td>" + (t.status === "pending"
          ? "<button type='button' class='primary' onclick=\"sendAction({action:'approve_topup',requestId:'" + t.id + "'})\">Approve</button> " +
            "<button type='button' class='danger' onclick=\"sendAction({action:'reject_topup',requestId:'" + t.id + "'})\">Reject</button>"
          : "-") + "</td></tr>"
      ).join("") || "<tr><td colspan='6' class='muted'>No topup requests</td></tr>";

      const audits = state.audits || [];
      document.getElementById("auditRows").innerHTML = audits.map(a =>
        "<tr><td>" + a.action + "</td><td class='muted'>" + a.reason + "</td></tr>"
      ).join("") || "<tr><td colspan='2' class='muted'>No audit logs</td></tr>";

      const fraud = state.fraudFlags || [];
      document.getElementById("fraudRows").innerHTML = fraud.map(f =>
        "<tr><td>" + f.category + "</td><td>" + f.severity + "</td><td class='muted'>" + f.detail +
        "</td><td>" + f.status + "</td><td>" + (f.status === "open"
          ? "<button type='button' class='primary' onclick=\"sendAction({action:'resolve_fraud_flag',flagId:'" + f.id + "',status:'cleared',note:'Cleared'})\">Clear</button> " +
            "<button type='button' class='danger' onclick=\"sendAction({action:'resolve_fraud_flag',flagId:'" + f.id + "',status:'confirmed_fraud',note:'Fraud'})\">Flag Fraud</button>"
          : "-") + "</td></tr>"
      ).join("") || "<tr><td colspan='5' class='muted'>No fraud flags</td></tr>";

      document.getElementById("adminTicketRows").innerHTML = tickets.map(t =>
        "<tr><td class='num'>" + t.id + "</td><td>" + t.subject + "</td><td>" + t.status + "</td><td>" +
        (t.status !== "resolved"
          ? "<button type='button' class='primary' onclick=\"sendAction({action:'resolve_ticket',ticketId:'" + t.id + "',adminNote:'Verified & resolved'})\">Resolve</button>"
          : "-") + "</td></tr>"
      ).join("") || "<tr><td colspan='4' class='muted'>No admin tickets</td></tr>";
    }

    render(fallbackState);
    openAppScreen("dashboard");
    fetch("/api/state")
      .then(r => r.json())
      .then(data => {
        if (data && (data.ok || data.wallet)) render(data);
      })
      .catch(() => {});
  </script>
</body>
</html>`;

  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
});

server.listen(port, host, () => {
  console.log(`BharatPips web app running on http://localhost:${port} (host=${host})`);
});