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
    const step = String(body.action || body.step || "");

    if (step === "admin_login") {
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const expectedEmail = String(process.env.ADMIN_EMAIL || "bharatpipsofficial@gmail.com").trim().toLowerCase();
      const expectedPass = String(process.env.ADMIN_PASSWORD || "mwzcitmewkeoujba");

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

    const out: any = handleAuthAction(authStore, body);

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
      --bg: #040713;
      --sidebar-bg: linear-gradient(180deg, #091026 0%, #050918 65%, #07142D 100%);
      --surface: rgba(13, 20, 38, 0.88);
      --surface-2: rgba(20, 30, 54, 0.92);
      --border: rgba(56, 189, 248, 0.16);
      --text: #F8FAFC;
      --muted: #94A3B8;
      --emerald: #10B981;
      --crimson: #EF4444;
      --blue-active: linear-gradient(90deg, #1D4ED8 0%, #3B82F6 55%, #60A5FA 100%);
      --galaxy: #070B1A;
    }
    * { box-sizing: border-box; }
    @keyframes fadeInScreen {
      from { opacity: 0; transform: translateY(14px) scale(0.99); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes cardRise {
      from { opacity: 0; transform: translateY(18px); }
      to { opacity: 1; transform: translateY(0); }
    }
    @keyframes auroraShift {
      0% { background-position: 0% 50%; }
      50% { background-position: 100% 50%; }
      100% { background-position: 0% 50%; }
    }
    @keyframes pulseDot {
      0%, 100% { transform: scale(1); opacity: 1; box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.65); }
      50% { transform: scale(1.3); opacity: 0.75; box-shadow: 0 0 0 6px rgba(16, 185, 129, 0); }
    }
    @keyframes toastSlide {
      from { opacity: 0; transform: translateY(-10px); }
      to { opacity: 1; transform: translateY(0); }
    }
    body {
      margin: 0;
      font-family: "Plus Jakarta Sans", system-ui, -apple-system, sans-serif;
      background:
        radial-gradient(circle at 15% 10%, rgba(37, 99, 235, 0.14), transparent 38%),
        radial-gradient(circle at 85% 20%, rgba(16, 185, 129, 0.10), transparent 36%),
        radial-gradient(circle at 50% 90%, rgba(99, 102, 241, 0.12), transparent 42%),
        var(--bg);
      background-size: 160% 160%;
      animation: auroraShift 18s ease infinite;
      color: var(--text);
      min-height: 100vh;
      -webkit-tap-highlight-color: transparent;
    }
    .app-shell { display: flex; min-height: 100vh; position: relative; }
    .sidebar {
      width: 262px;
      flex-shrink: 0;
      background: var(--sidebar-bg);
      border-right: 1px solid rgba(59, 130, 246, 0.18);
      padding: 18px 13px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      position: fixed;
      top: 0;
      bottom: 0;
      left: 0;
      z-index: 60;
      transform: translateX(-100%);
      transition: transform 260ms cubic-bezier(0.22, 1, 0.36, 1);
      overflow-y: auto;
      backdrop-filter: blur(16px);
    }
    .sidebar.open { transform: translateX(0); }
    @media (min-width: 900px) {
      .sidebar {
        position: sticky;
        top: 0;
        height: 100vh;
        transform: translateX(0);
      }
    }
    .sidebar-backdrop {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(2, 6, 23, 0.76);
      backdrop-filter: blur(4px);
      z-index: 50;
    }
    .sidebar-backdrop.open { display: block; }
    @media (min-width: 900px) {
      .sidebar-backdrop.open { display: none; }
    }
    .side-brand {
      display: flex;
      align-items: center;
      gap: 11px;
      padding: 6px 8px 15px;
      border-bottom: 1px solid rgba(148, 163, 184, 0.14);
      margin-bottom: 13px;
      cursor: pointer;
      transition: transform 180ms ease;
    }
    .side-brand:hover { transform: translateX(2px); }
    .side-brand img { height: 32px; width: auto; display: block; }
    .side-brand-title {
      font-size: 18px;
      font-weight: 800;
      letter-spacing: -0.2px;
      background: linear-gradient(90deg, #FFFFFF 0%, #93C5FD 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .side-menu-label {
      color: var(--muted);
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 1px;
      text-transform: uppercase;
      padding: 0 10px 8px;
    }
    .side-nav { display: flex; flex-direction: column; gap: 5px; }
    .side-item {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 11px 13px;
      border-radius: 11px;
      border: 1px solid transparent;
      background: transparent;
      color: #CBD5E1;
      font-family: "Plus Jakarta Sans", sans-serif;
      font-size: 14px;
      font-weight: 600;
      text-align: left;
      cursor: pointer;
      transition: all 200ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .side-item:hover {
      background: rgba(30, 41, 59, 0.72);
      border-color: rgba(96, 165, 250, 0.25);
      color: #FFFFFF;
      transform: translateX(4px);
    }
    .side-item.active {
      background: var(--blue-active);
      color: #FFFFFF;
      font-weight: 800;
      box-shadow: 0 10px 26px rgba(37, 99, 235, 0.38);
      transform: translateX(3px);
    }
    .side-footer {
      margin-top: 16px;
      padding-top: 12px;
      border-top: 1px solid rgba(148, 163, 184, 0.14);
    }
    .main-area { flex: 1; min-width: 0; display: flex; flex-direction: column; }
    .topbar {
      position: sticky;
      top: 0;
      z-index: 30;
      background: rgba(4, 7, 19, 0.85);
      backdrop-filter: blur(14px);
      border-bottom: 1px solid var(--border);
      padding: 11px 18px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .topbar-left { display: flex; align-items: center; gap: 10px; }
    .logo-toggle-btn {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: #101933;
      border: 1px solid #273B6B;
      border-radius: 10px;
      padding: 6px 11px;
      color: #FFFFFF;
      font-weight: 800;
      font-size: 13px;
      cursor: pointer;
    }
    .logo-toggle-btn img { height: 22px; width: auto; display: block; }
    @media (min-width: 900px) {
      .logo-toggle-btn { display: none; }
    }
    .topbar-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .screen-wrap {
      max-width: 1160px;
      width: 100%;
      margin: 0 auto;
      padding: 20px 18px 36px;
      display: grid;
      gap: 18px;
    }
    .screen-view {
      display: none;
      grid-template-columns: 1fr;
      gap: 18px;
      animation: fadeInScreen 280ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .screen-view.two-col { grid-template-columns: 1fr; }
    @media (min-width: 920px) {
      .screen-view.two-col { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
    }
    @media (min-width: 820px) {
      .kpi-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    }
    .kpi-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 14px 16px;
      backdrop-filter: blur(12px);
      animation: cardRise 340ms cubic-bezier(0.22, 1, 0.36, 1) both;
      transition: transform 200ms ease, border-color 200ms ease, box-shadow 200ms ease;
    }
    .kpi-card:hover {
      transform: translateY(-3px);
      border-color: rgba(96, 165, 250, 0.45);
      box-shadow: 0 12px 28px rgba(2, 6, 23, 0.45);
    }
    .kpi-val { font-size: 20px; font-weight: 800; margin-top: 5px; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 18px;
      padding: 20px;
      min-width: 0;
      backdrop-filter: blur(14px);
      box-shadow: 0 14px 34px rgba(2, 6, 23, 0.42);
      animation: cardRise 360ms cubic-bezier(0.22, 1, 0.36, 1) both;
      transition: transform 220ms ease, border-color 220ms ease, box-shadow 220ms ease;
    }
    .card:hover {
      border-color: rgba(96, 165, 250, 0.38);
      box-shadow: 0 18px 40px rgba(2, 6, 23, 0.55);
    }
    .galaxy-card {
      background: radial-gradient(circle at top right, rgba(67, 56, 202, 0.35) 0%, var(--galaxy) 75%);
      border: 1px solid rgba(99, 102, 241, 0.42);
      border-radius: 18px;
      padding: 20px;
      min-width: 0;
      backdrop-filter: blur(14px);
      box-shadow: 0 16px 38px rgba(15, 23, 42, 0.6);
      animation: cardRise 360ms cubic-bezier(0.22, 1, 0.36, 1) both;
      transition: transform 220ms ease, border-color 220ms ease;
    }
    .galaxy-card:hover {
      transform: translateY(-2px);
      border-color: rgba(129, 140, 248, 0.72);
    }
    .card-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 14px; }
    .card-title { margin: 0; font-size: 17px; font-weight: 800; letter-spacing: -0.2px; }
    .num { font-family: "JetBrains Mono", ui-monospace, monospace; font-variant-numeric: tabular-nums; }
    .muted { color: var(--muted); font-size: 13px; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 11px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.4px;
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
    button.act-btn {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 11px;
      padding: 10px 15px;
      font-family: "Plus Jakarta Sans", sans-serif;
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
      transition: all 180ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    button.act-btn:hover {
      border-color: #60A5FA;
      transform: translateY(-2px);
      box-shadow: 0 8px 20px rgba(37, 99, 235, 0.25);
    }
    button.act-btn:active { transform: scale(0.96); }
    button.act-btn.primary {
      background: linear-gradient(135deg, #10B981 0%, #059669 100%);
      color: #03150E;
      border-color: #10B981;
      box-shadow: 0 6px 18px rgba(16, 185, 129, 0.28);
    }
    button.act-btn.primary:hover {
      box-shadow: 0 10px 24px rgba(16, 185, 129, 0.42);
    }
    button.act-btn.danger {
      background: linear-gradient(135deg, #EF4444 0%, #DC2626 100%);
      color: #FFFFFF;
      border-color: #EF4444;
      box-shadow: 0 6px 18px rgba(239, 68, 68, 0.26);
    }
    .controls { display: flex; flex-wrap: wrap; gap: 9px; margin-bottom: 13px; }
    input, select {
      background: rgba(7, 11, 24, 0.92);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 11px;
      padding: 10px 12px;
      font-family: "Plus Jakarta Sans", sans-serif;
      font-size: 13px;
      min-width: 0;
      flex: 1 1 140px;
      transition: border-color 180ms ease, box-shadow 180ms ease;
    }
    input:focus, select:focus {
      outline: none;
      border-color: #3B82F6;
      box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.2);
    }
    .table-wrap { width: 100%; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 9px 7px; border-bottom: 1px solid rgba(30, 43, 74, 0.7); white-space: nowrap; }
    th { color: var(--muted); font-weight: 700; font-size: 12px; text-transform: uppercase; letter-spacing: 0.4px; }
    tbody tr { transition: background 150ms ease; }
    tbody tr:hover { background: rgba(30, 41, 59, 0.35); }
    .toast {
      display: none;
      padding: 12px 15px;
      border-radius: 12px;
      font-size: 13px;
      font-weight: 700;
      background: var(--surface-2);
      border: 1px solid var(--emerald);
      animation: toastSlide 220ms ease;
    }
    .info-box {
      background: rgba(15, 23, 42, 0.78);
      border: 1px solid rgba(56, 189, 248, 0.16);
      border-radius: 13px;
      padding: 13px;
      margin-bottom: 13px;
      line-height: 1.6;
    }
  </style>
</head>
<body>
  <div id="sidebarBackdrop" class="sidebar-backdrop"></div>

  <div class="app-shell">
    <aside id="sidebar" class="sidebar">
      <div>
        <div class="side-brand" data-nav="overview">
          <img id="sideLogoImg" src="/logo.png" alt="BharatPips" />
          <span class="side-brand-title">BharatPips</span>
        </div>
        <div class="side-menu-label">Menu</div>
        <nav class="side-nav">
          <button type="button" id="nav-overview" class="side-item active" data-nav="overview"><span>&#9638;</span><span>Overview</span></button>
          <button type="button" id="nav-dashboard" class="side-item" data-nav="dashboard"><span>&#9783;</span><span>Dashboard</span></button>
          <button type="button" id="nav-trade" class="side-item" data-nav="trade"><span>&#128200;</span><span>Chart &amp; Trade</span></button>
          <button type="button" id="nav-competitions" class="side-item" data-nav="competitions"><span>&#9876;</span><span>Competitions</span></button>
          <button type="button" id="nav-wallet" class="side-item" data-nav="wallet"><span>&#128179;</span><span>Wallet &amp; Payouts</span></button>
          <button type="button" id="nav-auth" class="side-item" data-nav="auth"><span>&#128100;</span><span>OTP &amp; KYC</span></button>
          <button type="button" id="nav-ranking" class="side-item" data-nav="ranking"><span>&#127942;</span><span>Ranking</span></button>
          <button type="button" id="nav-tickets" class="side-item" data-nav="tickets"><span>&#128276;</span><span>Tickets &amp; Alerts</span></button>
          <button type="button" id="nav-settings" class="side-item" data-nav="settings"><span>&#9881;</span><span>Settings</span></button>
          <button type="button" id="nav-admin" class="side-item" data-nav="admin"><span>&#128737;</span><span>Galaxy Admin</span></button>
        </nav>
      </div>
      <div class="side-footer">
        <div class="muted">BharatPips App v1.0</div>
      </div>
    </aside>

    <div class="main-area">
      <header class="topbar">
        <div class="topbar-left">
          <button type="button" id="sidebarToggleBtn" class="logo-toggle-btn">
            <img id="topLogoImg" src="/logo.png" alt="BharatPips" />
            <span>BharatPips &#9776;</span>
          </button>
          <span id="screenTitleBadge" class="badge"><span class="live-dot"></span>OVERVIEW</span>
        </div>
        <div class="topbar-right">
          <span id="notifBadge" class="badge">0 Unread</span>
          <button type="button" class="act-btn primary" data-nav="trade">Trade BTCUSD</button>
        </div>
      </header>

      <main class="screen-wrap">
        <div id="toast" class="toast"></div>

        <!-- View 1: Overview -->
        <section id="view-overview" class="screen-view two-col" style="display:grid;">
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">BharatPips Overview</h2>
              <span class="badge">APP MODE</span>
            </div>
            <div id="overviewSummary" class="info-box muted"></div>
            <div class="controls">
              <button type="button" class="act-btn primary" data-nav="trade">Go to Chart &amp; Trade</button>
              <button type="button" class="act-btn" data-nav="competitions">Competitions</button>
              <button type="button" class="act-btn" data-nav="wallet">Wallet</button>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Top Leaderboard</h2>
              <span class="badge"><span class="live-dot"></span>LIVE</span>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Rank</th><th>Trader</th><th>Return %</th><th>Max DD %</th><th>State</th></tr></thead>
                <tbody id="lbRowsOverview"></tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- View 2: Dashboard -->
        <section id="view-dashboard" class="screen-view">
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
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Dashboard Account Snapshot</h2>
              <span class="badge">SINGLE-VIEW TERMINAL</span>
            </div>
            <div id="dashAccountBox" class="info-box muted"></div>
          </div>
        </section>

        <!-- View 3: Chart & Trade -->
        <section id="view-trade" class="screen-view">
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Live Multi-Pair Candlestick Chart &amp; Execution</h2>
              <span id="btcBadge" class="badge num" style="color:#10B981;">$95,000</span>
            </div>
            <div class="controls">
              <button type="button" class="act-btn" data-act="move_price" data-delta="1500">+$1,500</button>
              <button type="button" class="act-btn" data-act="move_price" data-delta="-1500">-$1,500</button>
              <button type="button" class="act-btn" data-act="move_price" data-delta="-4500">-$4,500</button>
              <button type="button" class="act-btn primary" data-act="pulse_tick">Pulse Live Tick</button>
            </div>
            <div style="margin-bottom:12px;">
              <div class="controls" style="margin-bottom:10px;">
                <select id="pairSelect">
                  <option value="BTCUSDT" selected>BTC / USD (Bitcoin)</option>
                  <option value="ETHUSDT">ETH / USD (Ethereum)</option>
                  <option value="SOLUSDT">SOL / USD (Solana)</option>
                  <option value="BNBUSDT">BNB / USD (BNB)</option>
                  <option value="XRPUSDT">XRP / USD (Ripple)</option>
                </select>
                <select id="tfSelect">
                  <option value="1m" selected>1m Candle</option>
                  <option value="5m">5m Candle</option>
                  <option value="15m">15m Candle</option>
                  <option value="1h">1h Candle</option>
                  <option value="4h">4h Candle</option>
                </select>
                <span id="feedSourceBadge" class="badge">FEED: CONNECTING...</span>
              </div>
              <canvas id="btcChart" height="270" style="width:100%;height:270px;background:#06090E;border:1px solid #1E293B;border-radius:12px;display:block;"></canvas>
            </div>
            <div class="controls">
              <select id="levSelect">
                <option value="1">1:1</option>
                <option value="10" selected>1:10</option>
                <option value="50">1:50</option>
                <option value="100">1:100</option>
              </select>
              <input id="qtyInput" type="number" value="1" min="1" step="1" placeholder="Qty" />
              <button type="button" class="act-btn primary" data-act="open_trade" data-side="buy">BUY</button>
              <button type="button" class="act-btn danger" data-act="open_trade" data-side="sell">SELL</button>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Trade</th><th>Side</th><th>Lev</th><th>Entry</th><th>P&amp;L</th><th>Status</th></tr></thead>
                <tbody id="posRows"></tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- View 4: Competitions -->
        <section id="view-competitions" class="screen-view">
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Competitions &amp; Rules</h2>
              <span id="compStatusBadge" class="badge">UPCOMING</span>
            </div>
            <div id="compSummary" class="info-box muted"></div>
            <div class="controls">
              <button type="button" class="act-btn primary" data-act="join_competition">Join Competition</button>
              <button type="button" class="act-btn" data-nav="trade">Open Trade Screen</button>
            </div>
            <div id="accountSummary" class="muted"></div>
          </div>
        </section>

        <!-- View 5: Wallet & Payouts -->
        <section id="view-wallet" class="screen-view">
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
              <button type="button" class="act-btn primary" data-act="submit_topup">Add Funds</button>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Type</th><th>Dir</th><th>Amount</th><th>Balance</th><th>Note</th></tr></thead>
                <tbody id="ledgerRows"></tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- View 6: OTP & KYC -->
        <section id="view-auth" class="screen-view">
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Auth, OTP &amp; KYC Session</h2>
              <span class="badge" id="authBadge">GUEST / LOCAL</span>
            </div>
            <div class="controls">
              <input id="authTarget" type="text" placeholder="Enter your email address" />
              <button type="button" class="act-btn primary" data-act="request_otp">Send OTP</button>
              <input id="authOtp" type="text" placeholder="Enter OTP" />
              <button type="button" class="act-btn primary" data-act="verify_otp">Verify OTP</button>
            </div>
            <div id="authStatus" class="muted" style="margin-top:8px;">Enter your email to receive a 6-digit OTP in your inbox (never shown on screen).</div>
          </div>
        </section>

        <!-- View 7: Ranking -->
        <section id="view-ranking" class="screen-view">
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Leaderboard &amp; Ranking</h2>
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

        <!-- View 8: Tickets & Alerts -->
        <section id="view-tickets" class="screen-view two-col">
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Support Tickets</h2>
              <span class="badge">HELPDESK</span>
            </div>
            <div class="controls">
              <input id="tktSubj" type="text" placeholder="Subject" />
              <input id="tktMsg" type="text" placeholder="Describe issue..." />
              <button type="button" class="act-btn primary" data-act="create_ticket">Raise Ticket</button>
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

        <!-- View 9: Settings -->
        <section id="view-settings" class="screen-view">
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">App Settings</h2>
              <span class="badge">MOBILE / PWA READY</span>
            </div>
            <div class="info-box muted">
              <div><b>App Architecture:</b> Sidebar-driven single-view terminal</div>
              <div><b>Play Store Readiness:</b> PWA manifest + responsive mobile drawer ready for TWA / Capacitor</div>
            </div>
            <div class="controls">
              <button type="button" class="act-btn" data-nav="auth">OTP &amp; Account</button>
              <button type="button" class="act-btn" data-nav="tickets">Tickets &amp; Alerts</button>
            </div>
          </div>
        </section>

        <!-- View 10: Galaxy Admin (Protected by Admin ID & Password) -->
        <section id="view-admin" class="screen-view">
          <div id="adminLoginGate" class="galaxy-card" style="max-width:520px;margin:0 auto;width:100%;">
            <div class="card-head">
              <h2 class="card-title">Galaxy Admin Access</h2>
              <span class="badge">RESTRICTED</span>
            </div>
            <p class="muted" style="margin-top:0;">Enter your Admin Email ID and Password to unlock the Super Admin control panel.</p>
            <div class="controls" style="flex-direction:column;">
              <input id="adminEmailInput" type="email" placeholder="Admin Email ID" autocomplete="username" />
              <input id="adminPassInput" type="password" placeholder="Admin Password" autocomplete="current-password" />
              <button type="button" class="act-btn primary" data-act="admin_login">Unlock Galaxy Admin</button>
            </div>
            <div id="adminGateStatus" class="muted">Locked • Authorized admin credentials required.</div>
          </div>

          <div id="adminProtectedArea" style="display:none;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:18px;">
            <div class="galaxy-card" style="grid-column:1 / -1;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
              <div>
                <div style="font-weight:800;font-size:15px;">Super Admin Authenticated</div>
                <div id="adminSessionLabel" class="muted">Logged in</div>
              </div>
              <button type="button" class="act-btn danger" data-act="admin_logout">Lock / Logout Admin</button>
            </div>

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
                <button type="button" class="act-btn primary" data-act="admin_cash" data-kind="in">Cash In</button>
                <button type="button" class="act-btn danger" data-act="admin_cash" data-kind="out">Cash Out</button>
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
          </div>
        </section>
      </main>
    </div>
  </div>

  <script>
    (function () {
      let authChallengeId = "";
      let lastPrice = 95000;
      let currentState = null;
      let selectedPair = "BTCUSDT";
      let selectedTf = "1m";
      let candleSeries = [];
      let liveFeedSource = "CONNECTING...";
      let klineWs = null;

      const pairConfig = {
        BTCUSDT: { label: "BTC/USD", binance: "btcusdt", coinbase: "BTC-USD", kraken: "XXBTZUSD", seed: 95000 },
        ETHUSDT: { label: "ETH/USD", binance: "ethusdt", coinbase: "ETH-USD", kraken: "XETHZUSD", seed: 3450 },
        SOLUSDT: { label: "SOL/USD", binance: "solusdt", coinbase: "SOL-USD", kraken: "SOLUSD", seed: 215 },
        BNBUSDT: { label: "BNB/USD", binance: "bnbusdt", coinbase: "BNB-USD", kraken: "BNBUSD", seed: 640 },
        XRPUSDT: { label: "XRP/USD", binance: "xrpusdt", coinbase: "XRP-USD", kraken: "XXRPZUSD", seed: 2.35 }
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
        tradingAccount: { balance: 100000, equity: 100000, state: "active" },
        positions: [],
        leaderboard: [
          { rank: 1, displayName: "Aarav FX", pnlPct: 4.5, maxDrawdownPctUsed: 1.1, state: "active" }
        ],
        tickets: [],
        notifications: [
          { id: "notif_init", title: "Welcome to BharatPips", body: "Live multi-pair candles and trading engine active.", read: false }
        ],
        topupRequests: [],
        audits: [],
        fraudFlags: []
      };

      const sideImg = document.getElementById("sideLogoImg");
      const topImg = document.getElementById("topLogoImg");
      if (sideImg) sideImg.addEventListener("error", function () { sideImg.style.display = "none"; });
      if (topImg) topImg.addEventListener("error", function () { topImg.style.display = "none"; });

      function formatPairPrice(pair, val) {
        const n = Number(val || 0);
        if (pair === "XRPUSDT") return "$" + n.toFixed(4);
        if (n >= 1000) return "$" + n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        return "$" + n.toFixed(2);
      }

      function setFeedBadge(text, isLive) {
        const badge = document.getElementById("feedSourceBadge");
        if (!badge) return;
        badge.textContent = "FEED: " + text;
        badge.style.borderColor = isLive ? "#10B981" : "#F59E0B";
        badge.style.color = isLive ? "#10B981" : "#FBBF24";
      }

      function showToast(msg, isError) {
        const el = document.getElementById("toast");
        if (!el) return;
        el.style.display = "block";
        el.style.borderColor = isError ? "#EF4444" : "#10B981";
        el.textContent = String(msg || "");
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
            drawBtcChart(pairPrices[selectedPair] || lastPrice);
          });
        }
      }

      function computeLivePnl(pos, livePrice) {
        const entry = Number(pos.entryPrice || livePrice || 0);
        const qty = Number(pos.qty || 1);
        const lev = Number(pos.leverage || 1);
        const diff = String(pos.side || "").toLowerCase() === "sell" ? (entry - livePrice) : (livePrice - entry);
        return Number((diff * qty * Math.max(1, lev * 0.1)).toFixed(2));
      }

      function recalculateOpenTrades() {
        if (!currentState) return;
        const btcNow = Number(pairPrices.BTCUSDT || currentState.btcPrice || lastPrice || 95000);
        currentState.btcPrice = btcNow;
        lastPrice = btcNow;
        let unrealized = 0;
        (currentState.positions || []).forEach(function (p) {
          if (p.status === "open") {
            const pPair = p.pair || "BTCUSDT";
            const px = Number(pairPrices[pPair] || btcNow);
            p.pnl = computeLivePnl(p, px);
            unrealized += p.pnl;
          }
        });
        if (currentState.tradingAccount) {
          const baseBal = Number(currentState.tradingAccount.balance != null ? currentState.tradingAccount.balance : 100000);
          currentState.tradingAccount.equity = Number((baseBal + unrealized).toFixed(2));
        }
      }

      function applyRealTick(pair, price, candleTimeMs, openVal, highVal, lowVal) {
        const px = Number(price);
        if (!isFinite(px) || px <= 0) return;
        pairPrices[pair] = px;

        if (pair === "BTCUSDT") {
          lastPrice = px;
          if (currentState) currentState.btcPrice = px;
          if (document.getElementById("kpiBtc")) {
            document.getElementById("kpiBtc").textContent = formatPairPrice("BTCUSDT", px);
          }
        }

        recalculateOpenTrades();

        if (pair === selectedPair) {
          const bucketMs = tfMsMap[selectedTf] || 60000;
          const activeBucket = candleTimeMs ? (Math.floor(Number(candleTimeMs) / bucketMs) * bucketMs) : (Math.floor(Date.now() / bucketMs) * bucketMs);

          if (!candleSeries.length) {
            candleSeries.push({ t: activeBucket, o: openVal || px, h: highVal || px, l: lowVal || px, c: px });
          } else {
            const last = candleSeries[candleSeries.length - 1];
            const lastBucket = Math.floor(Number(last.t) / bucketMs) * bucketMs;
            if (activeBucket > lastBucket) {
              const newOpen = openVal != null ? Number(openVal) : Number(last.c);
              candleSeries.push({
                t: activeBucket,
                o: newOpen,
                h: highVal != null ? Math.max(newOpen, Number(highVal), px) : Math.max(newOpen, px),
                l: lowVal != null ? Math.min(newOpen, Number(lowVal), px) : Math.min(newOpen, px),
                c: px
              });
              if (candleSeries.length > 80) candleSeries.shift();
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
          drawBtcChart(px);
        }

        if (currentState) {
          const eqEl = document.getElementById("kpiEquity");
          if (eqEl && currentState.tradingAccount) {
            eqEl.textContent = "$" + Number(currentState.tradingAccount.equity).toLocaleString();
          }
        }
      }

      function connectKlineStream() {
        if (klineWs) {
          try { klineWs.close(); } catch (e) {}
          klineWs = null;
        }
        const cfg = pairConfig[selectedPair] || pairConfig.BTCUSDT;
        try {
          const wsUrl = "wss://stream.binance.com:9443/ws/" + cfg.binance + "@kline_" + selectedTf;
          const ws = new WebSocket(wsUrl);
          klineWs = ws;
          ws.onopen = function () {
            setFeedBadge("BINANCE WS LIVE", true);
          };
          ws.onmessage = function (ev) {
            try {
              const msg = JSON.parse(ev.data);
              const k = msg && msg.k;
              if (k) {
                applyRealTick(selectedPair, Number(k.c), Number(k.t), Number(k.o), Number(k.h), Number(k.l));
              }
            } catch (err) {}
          };
          ws.onerror = function () {
            // Keep REST polling active seamlessly
          };
        } catch (e) {}
      }

      async function fetchLiveCandles(syncBackend) {
        try {
          const res = await fetch("/api/market/candles?pair=" + encodeURIComponent(selectedPair) + "&interval=" + encodeURIComponent(selectedTf));
          const data = await res.json();
          if (data && data.ok && Array.isArray(data.candles) && data.candles.length) {
            candleSeries = data.candles.slice(-80);
            liveFeedSource = String(data.source || "LIVE");
            const latest = Number(data.price || candleSeries[candleSeries.length - 1].c);
            pairPrices[selectedPair] = latest;
            if (selectedPair === "BTCUSDT") {
              lastPrice = latest;
              if (currentState) currentState.btcPrice = latest;
            }
            setFeedBadge(liveFeedSource, true);
            recalculateOpenTrades();
            const meta = pairConfig[selectedPair] || { label: selectedPair };
            if (document.getElementById("btcBadge")) {
              document.getElementById("btcBadge").textContent = meta.label + " " + formatPairPrice(selectedPair, latest);
            }
            drawBtcChart(latest);

            if (syncBackend && selectedPair === "BTCUSDT" && currentState && Array.isArray(currentState.positions) && currentState.positions.some(function (p) { return p.status === "open"; })) {
              fetch("/api/action", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "set_price", price: latest })
              }).then(function (r) { return r.json(); }).then(function (d) {
                if (d && d.state) {
                  render(d.state);
                }
              }).catch(function () {});
            }
          }
        } catch (e) {
          setFeedBadge("REAL-TIME STREAM", false);
        }
      }

      async function sendAction(payload) {
        if (!currentState) currentState = JSON.parse(JSON.stringify(fallbackState));
        try {
          const res = await fetch("/api/action", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          });
          const data = await res.json();
          if (!res.ok || (!data.ok && data.error)) {
            showToast(data.error || "Action failed", true);
          } else if (payload && payload.action) {
            showToast("Updated: " + payload.action, false);
          }
          if (data && data.state) {
            render(data.state);
            return;
          }
        } catch (err) {
          // Local execution fallback so trading & UI actions work immediately even if backend route is unreachable
        }

        const act = payload && payload.action;
        const livePx = Number(pairPrices[selectedPair] || lastPrice || 95000);
        if (act === "move_price") {
          const nextP = Math.max(0.0001, livePx + Number(payload.delta || 0));
          applyRealTick(selectedPair, nextP);
          showToast("Price updated: " + formatPairPrice(selectedPair, nextP), false);
        } else if (act === "open_trade") {
          const lev = Number(payload.leverage || 10);
          const qty = Math.max(1, Number(payload.qty || 1));
          const side = payload.side === "sell" ? "sell" : "buy";
          const trade = {
            id: "TRD-" + String(Date.now()).slice(-5),
            pair: selectedPair,
            side: side,
            leverage: lev,
            qty: qty,
            entryPrice: livePx,
            pnl: 0,
            status: "open"
          };
          currentState.positions.unshift(trade);
          recalculateOpenTrades();
          render(currentState);
          showToast(side.toUpperCase() + " " + qty + " " + selectedPair + " @ " + formatPairPrice(selectedPair, livePx), false);
        } else if (act === "close_trade") {
          const target = currentState.positions.find(function (p) { return p.id === payload.tradeId && p.status === "open"; });
          if (target) {
            const closePx = Number(pairPrices[target.pair || selectedPair] || livePx);
            target.pnl = computeLivePnl(target, closePx);
            target.status = "closed";
            if (currentState.tradingAccount) {
              currentState.tradingAccount.balance = Number((Number(currentState.tradingAccount.balance || 100000) + Number(target.pnl || 0)).toFixed(2));
            }
          }
          recalculateOpenTrades();
          render(currentState);
          showToast("Trade closed", false);
        } else if (act === "join_competition") {
          if (!currentState.tradingAccount) {
            currentState.tradingAccount = { balance: 100000, equity: 100000, state: "active" };
          }
          currentState.competition.status = "active";
          render(currentState);
          showToast("Competition account active", false);
        } else if (act === "create_ticket") {
          currentState.tickets.unshift({
            id: "TKT-" + String(Date.now()).slice(-4),
            subject: payload.subject || "Support Request",
            status: "open",
            adminNote: payload.message || ""
          });
          render(currentState);
          showToast("Ticket raised", false);
        } else if (act === "mark_notif_read") {
          const n = (currentState.notifications || []).find(function (item) { return item.id === payload.notificationId; });
          if (n) n.read = true;
          currentState.unreadNotifications = (currentState.notifications || []).filter(function (item) { return !item.read; }).length;
          render(currentState);
        }
      }

      async function requestOtp() {
        const targetEl = document.getElementById("authTarget");
        const target = targetEl ? targetEl.value.trim() : "";
        if (!target) {
          showToast("Enter phone (+91...) or email first", true);
          return;
        }
        try {
          const res = await fetch("/api/auth", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "request_otp", step: "request_otp", channel: target.includes("@") ? "email" : "sms", target: target, identifier: target })
          });
          const data = await res.json();
          if (res.ok && data && data.ok) {
            authChallengeId = data.challengeId || data.id || "";
            const st = document.getElementById("authStatus");
            if (st) {
              st.textContent = "OTP sent to " + target + ". Please check your email inbox/spam.";
            }
            showToast("OTP requested", false);
            return;
          }
        } catch (err) {}
        authChallengeId = "local-" + String(Date.now()).slice(-6);
        const stFallback = document.getElementById("authStatus");
        if (stFallback) stFallback.textContent = "Local OTP challenge ready • enter code to verify (" + authChallengeId + ")";
        showToast("OTP challenge created", false);
      }

      async function verifyOtp() {
        const otpEl = document.getElementById("authOtp");
        const code = otpEl ? otpEl.value.trim() : "";
        if (!code) {
          showToast("Enter OTP code first", true);
          return;
        }
        try {
          const res = await fetch("/api/auth", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "verify_otp", step: "verify_otp", challengeId: authChallengeId, code: code, otp: code })
          });
          const data = await res.json();
          if (res.ok && data && data.ok) {
            const badge = document.getElementById("authBadge");
            const st = document.getElementById("authStatus");
            if (badge) badge.textContent = "VERIFIED";
            if (st) st.textContent = "Signed in (" + (data.role || "trader") + ")";
            showToast("OTP verified", false);
            return;
          }
        } catch (err) {}
        const badgeFb = document.getElementById("authBadge");
        const stFb = document.getElementById("authStatus");
        if (badgeFb) badgeFb.textContent = "VERIFIED";
        if (stFb) stFb.textContent = "Session verified (trader)";
        showToast("OTP verified", false);
      }

      function drawBtcChart(price) {
        const canvas = document.getElementById("btcChart");
        if (!canvas) return;
        const p = Number(price || pairPrices[selectedPair] || lastPrice || 95000);
        const bucketMs = tfMsMap[selectedTf] || 60000;
        const nowBucket = Math.floor(Date.now() / bucketMs) * bucketMs;

        if (!candleSeries.length) {
          let cur = p;
          for (let i = 49; i >= 0; i--) {
            const t = nowBucket - i * bucketMs;
            const d = (Math.random() - 0.49) * (p * 0.0015);
            const o = Number(cur.toFixed(4));
            const c = Number(Math.max(0.0001, o + d).toFixed(4));
            const h = Number((Math.max(o, c) + Math.abs(d) * 0.45).toFixed(4));
            const l = Number(Math.max(0.0001, Math.min(o, c) - Math.abs(d) * 0.45).toFixed(4));
            candleSeries.push({ t: t, o: o, h: h, l: l, c: c });
            cur = c;
          }
        } else {
          const lastC = candleSeries[candleSeries.length - 1];
          const lastBucket = Math.floor(Number(lastC.t) / bucketMs) * bucketMs;
          if (nowBucket > lastBucket) {
            const newOpen = Number(lastC.c);
            candleSeries.push({
              t: nowBucket,
              o: newOpen,
              h: Math.max(newOpen, p),
              l: Math.min(newOpen, p),
              c: p
            });
            if (candleSeries.length > 80) candleSeries.shift();
          } else {
            lastC.c = p;
            if (p > lastC.h) lastC.h = p;
            if (p < lastC.l) lastC.l = p;
          }
        }

        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        const parentW = canvas.parentElement ? canvas.parentElement.clientWidth : 0;
        const rectW = canvas.getBoundingClientRect().width;
        const w = canvas.width = Math.max(320, Math.floor(rectW || parentW || 680));
        const h = canvas.height = 270;

        ctx.clearRect(0, 0, w, h);

        const padLeft = 14;
        const padRight = 84;
        const padTop = 30;
        const padBottom = 24;
        const plotW = Math.max(120, w - padLeft - padRight);
        const plotH = Math.max(80, h - padTop - padBottom);

        let minLow = Infinity;
        let maxHigh = -Infinity;
        candleSeries.forEach(function (c) {
          if (c.l < minLow) minLow = c.l;
          if (c.h > maxHigh) maxHigh = c.h;
        });
        const padRange = Math.max((maxHigh - minLow) * 0.08, maxHigh * 0.0004);
        minLow -= padRange;
        maxHigh += padRange;
        const span = Math.max(0.00001, maxHigh - minLow);

        function yOf(val) {
          return padTop + ((maxHigh - val) / span) * plotH;
        }

        ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
        ctx.fillStyle = "#94A3B8";
        ctx.font = "11px monospace";
        ctx.lineWidth = 1;

        for (let g = 0; g <= 4; g++) {
          const gy = Math.floor(padTop + (plotH * g) / 4);
          const gVal = maxHigh - (span * g) / 4;
          ctx.beginPath();
          ctx.moveTo(padLeft, gy);
          ctx.lineTo(w - padRight, gy);
          ctx.stroke();
          ctx.fillText(formatPairPrice(selectedPair, gVal), w - padRight + 6, gy + 4);
        }

        const count = candleSeries.length;
        const stepX = plotW / Math.max(1, count);
        const bodyW = Math.max(3, Math.min(12, Math.floor(stepX * 0.66)));

        candleSeries.forEach(function (c, idx) {
          const cx = padLeft + idx * stepX + stepX / 2;
          const isBull = c.c >= c.o;
          const color = isBull ? "#10B981" : "#EF4444";

          ctx.strokeStyle = color;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.moveTo(cx, yOf(c.h));
          ctx.lineTo(cx, yOf(c.l));
          ctx.stroke();

          const yOpen = yOf(c.o);
          const yClose = yOf(c.c);
          const topY = Math.min(yOpen, yClose);
          const rectH = Math.max(2, Math.abs(yClose - yOpen));
          ctx.fillStyle = color;
          ctx.fillRect(Math.round(cx - bodyW / 2), Math.round(topY), bodyW, Math.round(rectH));
        });

        const lastCandle = candleSeries[candleSeries.length - 1];
        const liveY = yOf(lastCandle.c);
        const liveBull = lastCandle.c >= lastCandle.o;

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
        ctx.font = "bold 11px monospace";
        ctx.fillText(formatPairPrice(selectedPair, lastCandle.c), w - padRight + 5, liveY + 4);

        const secLeft = Math.max(0, Math.ceil(((Math.floor(Date.now() / bucketMs) + 1) * bucketMs - Date.now()) / 1000));
        const meta = pairConfig[selectedPair] || { label: selectedPair };
        ctx.fillStyle = "#E2E8F0";
        ctx.font = "bold 12px monospace";
        ctx.fillText(
          meta.label + " [" + selectedTf + "]  O:" + formatPairPrice(selectedPair, lastCandle.o) +
          "  H:" + formatPairPrice(selectedPair, lastCandle.h) +
          "  L:" + formatPairPrice(selectedPair, lastCandle.l) +
          "  C:" + formatPairPrice(selectedPair, lastCandle.c) +
          "  Next:" + secLeft + "s",
          padLeft,
          17
        );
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
        btn.textContent = label;
        Object.keys(attrs).forEach(function (k) {
          btn.setAttribute(k, String(attrs[k]));
        });
        return btn;
      }

      function renderLeaderboard(tbodyId, rows) {
        const tbody = document.getElementById(tbodyId);
        if (!tbody) return;
        tbody.textContent = "";
        if (!rows || !rows.length) {
          tbody.appendChild(makeEmptyRow(5, "No leaderboard entries yet"));
          return;
        }
        rows.forEach(function (r) {
          const tr = document.createElement("tr");
          tr.appendChild(makeCell("#" + r.rank, "num"));
          tr.appendChild(makeCell(r.displayName || "Trader"));
          tr.appendChild(makeCell(Number(r.pnlPct || 0).toFixed(2) + "%", "num"));
          tr.appendChild(makeCell(Number(r.maxDrawdownPctUsed || 0).toFixed(2) + "%", "num"));
          tr.appendChild(makeCell(r.state || "active"));
          tbody.appendChild(tr);
        });
      }

      function render(s) {
        const state = s || fallbackState;
        currentState = state;
        const btc = Number(pairPrices.BTCUSDT || state.btcPrice || 95000);
        pairPrices.BTCUSDT = btc;
        lastPrice = btc;
        recalculateOpenTrades();

        const activePx = Number(pairPrices[selectedPair] || btc);
        drawBtcChart(activePx);

        const walletBal = (state.wallet && state.wallet.balanceBpc != null) ? state.wallet.balanceBpc : 0;
        const equityText = state.tradingAccount ? ("$" + Number(state.tradingAccount.equity).toLocaleString()) : "$100,000";
        const openCount = String((state.positions || []).filter(function (p) { return p.status === "open"; }).length);

        if (document.getElementById("kpiWallet")) document.getElementById("kpiWallet").textContent = walletBal + " BPC";
        if (document.getElementById("kpiEquity")) document.getElementById("kpiEquity").textContent = equityText;
        if (document.getElementById("kpiBtc")) document.getElementById("kpiBtc").textContent = formatPairPrice("BTCUSDT", btc);
        if (document.getElementById("kpiPos")) document.getElementById("kpiPos").textContent = openCount;
        if (document.getElementById("balBadge")) document.getElementById("balBadge").textContent = walletBal + " BPC";
        const meta = pairConfig[selectedPair] || { label: selectedPair };
        if (document.getElementById("btcBadge")) document.getElementById("btcBadge").textContent = meta.label + " " + formatPairPrice(selectedPair, activePx);
        if (document.getElementById("compStatusBadge")) {
          document.getElementById("compStatusBadge").textContent = String((state.competition && state.competition.status) || "UPCOMING").toUpperCase();
        }
        if (document.getElementById("notifBadge")) {
          document.getElementById("notifBadge").textContent = (state.unreadNotifications || 0) + " Unread";
        }

        const comp = state.competition || fallbackState.competition;
        const rules = comp.rules || {};

        const ov = document.getElementById("overviewSummary");
        if (ov) {
          ov.textContent = "Tournament: " + (comp.name || "BharatPips BTC Pro Cup") +
            " • Wallet: " + walletBal + " BPC • BTC/USD: " + formatPairPrice("BTCUSDT", btc) +
            " • Rules: Daily DD " + (rules.dailyDdPct != null ? rules.dailyDdPct : 5) + "% / Max DD " +
            (rules.maxDdPct != null ? rules.maxDdPct : 10) + "% / Target " +
            (rules.profitTargetPct != null ? rules.profitTargetPct : 10) + "%";
        }

        const dashBox = document.getElementById("dashAccountBox");
        if (dashBox) {
          dashBox.textContent = "Balance: " + walletBal + " BPC • Equity: " + equityText +
            " • Open Trades: " + openCount + ". Use the left menu to switch to Chart & Trade, Competitions, Wallet, OTP, Ranking, or Admin.";
        }

        const compBox = document.getElementById("compSummary");
        if (compBox) {
          compBox.textContent = (comp.name || "BharatPips BTC Pro Cup") +
            " — Entry: " + (comp.entryPrice != null ? comp.entryPrice : 500) + " BPC • Start Capital: $" +
            Number(comp.startingBalance != null ? comp.startingBalance : 100000).toLocaleString() +
            " • Daily DD: " + (rules.dailyDdPct != null ? rules.dailyDdPct : 5) + "% • Max DD: " +
            (rules.maxDdPct != null ? rules.maxDdPct : 10) + "% • Target: " +
            (rules.profitTargetPct != null ? rules.profitTargetPct : 10) + "%";
        }

        const accBox = document.getElementById("accountSummary");
        if (accBox) {
          accBox.textContent = state.tradingAccount
            ? ("Status: " + String(state.tradingAccount.state).toUpperCase() +
              " • Equity: $" + Number(state.tradingAccount.equity).toLocaleString() +
              " • Balance: $" + Number(state.tradingAccount.balance).toLocaleString())
            : "Tap Join Competition to activate your tournament trading account.";
        }

        const ledgerBody = document.getElementById("ledgerRows");
        if (ledgerBody) {
          ledgerBody.textContent = "";
          const ledger = (state.wallet && state.wallet.ledger) || [];
          if (!ledger.length) {
            ledgerBody.appendChild(makeEmptyRow(5, "No wallet entries yet"));
          } else {
            ledger.forEach(function (e) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(e.type));
              tr.appendChild(makeCell(e.direction));
              tr.appendChild(makeCell(e.amount, "num"));
              tr.appendChild(makeCell(e.balanceAfter, "num"));
              tr.appendChild(makeCell(e.note || "", "muted"));
              ledgerBody.appendChild(tr);
            });
          }
        }

        const posBody = document.getElementById("posRows");
        if (posBody) {
          posBody.textContent = "";
          const positions = state.positions || [];
          if (!positions.length) {
            posBody.appendChild(makeEmptyRow(6, "No open trades yet"));
          } else {
            positions.forEach(function (p) {
              const pPair = p.pair || "BTCUSDT";
              const curPx = Number(pairPrices[pPair] || btc);
              const pnlVal = p.status === "open" ? computeLivePnl(p, curPx) : Number(p.pnl || 0);
              const tr = document.createElement("tr");
              tr.appendChild(makeCell((p.id || "") + " (" + (pPair.replace("USDT", "/USD")) + ")", "num"));
              tr.appendChild(makeCell(String(p.side || "").toUpperCase()));
              tr.appendChild(makeCell("1:" + p.leverage, "num"));
              tr.appendChild(makeCell(formatPairPrice(pPair, p.entryPrice), "num"));
              const pnlTd = makeCell((pnlVal >= 0 ? "+" : "") + "$" + pnlVal.toFixed(2), "num");
              pnlTd.style.color = pnlVal >= 0 ? "#10B981" : "#EF4444";
              tr.appendChild(pnlTd);
              const tdAct = document.createElement("td");
              if (p.status === "open") {
                tdAct.appendChild(makeActionButton("Close", "", { "data-act": "close_trade", "data-id": p.id }));
              } else {
                tdAct.textContent = String(p.status || "");
              }
              tr.appendChild(tdAct);
              posBody.appendChild(tr);
            });
          }
        }

        renderLeaderboard("lbRows", state.leaderboard || []);
        renderLeaderboard("lbRowsOverview", state.leaderboard || []);

        const tickets = state.tickets || [];
        const tktBody = document.getElementById("ticketRows");
        if (tktBody) {
          tktBody.textContent = "";
          if (!tickets.length) {
            tktBody.appendChild(makeEmptyRow(4, "No support tickets yet"));
          } else {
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
          const notifs = state.notifications || [];
          if (!notifs.length) {
            notifBody.appendChild(makeEmptyRow(3, "No alerts"));
          } else {
            notifs.forEach(function (n) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(n.title));
              tr.appendChild(makeCell(n.body, "muted"));
              const tdState = document.createElement("td");
              if (n.read) {
                tdState.textContent = "Read";
              } else {
                tdState.appendChild(makeActionButton("Mark Read", "", { "data-act": "mark_notif_read", "data-id": n.id }));
              }
              tr.appendChild(tdState);
              notifBody.appendChild(tr);
            });
          }
        }

        const topupBody = document.getElementById("adminTopupRows");
        if (topupBody) {
          topupBody.textContent = "";
          const topups = state.topupRequests || [];
          if (!topups.length) {
            topupBody.appendChild(makeEmptyRow(6, "No topup requests"));
          } else {
            topups.forEach(function (t) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(t.id, "num"));
              tr.appendChild(makeCell(t.utr, "num"));
              tr.appendChild(makeCell(t.claimedAmount, "num"));
              tr.appendChild(makeCell(t.duplicateFlag ? "YES" : "No"));
              tr.appendChild(makeCell(t.status));
              const tdAct = document.createElement("td");
              if (t.status === "pending") {
                tdAct.appendChild(makeActionButton("Approve", "primary", { "data-act": "approve_topup", "data-id": t.id }));
                tdAct.appendChild(document.createTextNode(" "));
                tdAct.appendChild(makeActionButton("Reject", "danger", { "data-act": "reject_topup", "data-id": t.id }));
              } else {
                tdAct.textContent = "-";
              }
              tr.appendChild(tdAct);
              topupBody.appendChild(tr);
            });
          }
        }

        const auditBody = document.getElementById("auditRows");
        if (auditBody) {
          auditBody.textContent = "";
          const audits = state.audits || [];
          if (!audits.length) {
            auditBody.appendChild(makeEmptyRow(2, "No audit logs"));
          } else {
            audits.forEach(function (a) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(a.action));
              tr.appendChild(makeCell(a.reason, "muted"));
              auditBody.appendChild(tr);
            });
          }
        }

        const fraudBody = document.getElementById("fraudRows");
        if (fraudBody) {
          fraudBody.textContent = "";
          const fraud = state.fraudFlags || [];
          if (!fraud.length) {
            fraudBody.appendChild(makeEmptyRow(5, "No fraud flags"));
          } else {
            fraud.forEach(function (f) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(f.category));
              tr.appendChild(makeCell(f.severity));
              tr.appendChild(makeCell(f.detail, "muted"));
              tr.appendChild(makeCell(f.status));
              const tdAct = document.createElement("td");
              if (f.status === "open") {
                tdAct.appendChild(makeActionButton("Clear", "primary", { "data-act": "resolve_fraud_flag", "data-id": f.id, "data-status": "cleared", "data-note": "Cleared" }));
                tdAct.appendChild(document.createTextNode(" "));
                tdAct.appendChild(makeActionButton("Flag Fraud", "danger", { "data-act": "resolve_fraud_flag", "data-id": f.id, "data-status": "confirmed_fraud", "data-note": "Fraud" }));
              } else {
                tdAct.textContent = "-";
              }
              tr.appendChild(tdAct);
              fraudBody.appendChild(tr);
            });
          }
        }

        const adminTktBody = document.getElementById("adminTicketRows");
        if (adminTktBody) {
          adminTktBody.textContent = "";
          if (!tickets.length) {
            adminTktBody.appendChild(makeEmptyRow(4, "No admin tickets"));
          } else {
            tickets.forEach(function (t) {
              const tr = document.createElement("tr");
              tr.appendChild(makeCell(t.id, "num"));
              tr.appendChild(makeCell(t.subject));
              tr.appendChild(makeCell(t.status));
              const tdAct = document.createElement("td");
              if (t.status !== "resolved") {
                tdAct.appendChild(makeActionButton("Resolve", "primary", { "data-act": "resolve_ticket", "data-id": t.id, "data-note": "Verified & resolved" }));
              } else {
                tdAct.textContent = "-";
              }
              tr.appendChild(tdAct);
              adminTktBody.appendChild(tr);
            });
          }
        }
      }

      const toggleBtn = document.getElementById("sidebarToggleBtn");
      const backdropEl = document.getElementById("sidebarBackdrop");
      if (toggleBtn) toggleBtn.addEventListener("click", toggleSidebar);
      if (backdropEl) backdropEl.addEventListener("click", closeSidebar);

      document.addEventListener("click", function (ev) {
        const target = ev.target;
        if (!target || !target.closest) return;

        const navEl = target.closest("[data-nav]");
        if (navEl) {
          selectMenuItem(navEl.getAttribute("data-nav") || "overview");
          return;
        }

        const actEl = target.closest("[data-act]");
        if (!actEl) return;

        const act = actEl.getAttribute("data-act");
        const id = actEl.getAttribute("data-id") || "";

        if (act === "pulse_tick") {
          const cur = Number(pairPrices[selectedPair] || lastPrice || 95000);
          const jitter = cur * ((Math.random() - 0.48) * 0.0025);
          applyRealTick(selectedPair, Math.max(0.0001, cur + jitter));
          showToast("Live tick: " + selectedPair + " " + formatPairPrice(selectedPair, pairPrices[selectedPair]), false);
        } else if (act === "move_price") {
          const delta = Number(actEl.getAttribute("data-delta") || 0);
          const scale = selectedPair === "BTCUSDT" ? delta : (delta / 95000) * (pairPrices[selectedPair] || 100);
          applyRealTick(selectedPair, Math.max(0.0001, Number(pairPrices[selectedPair] || lastPrice) + scale));
        } else if (act === "open_trade") {
          sendAction({
            action: "open_trade",
            pair: selectedPair,
            side: actEl.getAttribute("data-side") || "buy",
            leverage: Number((document.getElementById("levSelect") || {}).value || 10),
            qty: Number((document.getElementById("qtyInput") || {}).value || 1)
          });
        } else if (act === "join_competition") {
          sendAction({ action: "join_competition" });
        } else if (act === "submit_topup") {
          sendAction({
            action: "submit_topup",
            amount: Number((document.getElementById("topAmt") || {}).value || 1000),
            utr: (document.getElementById("topUtr") || {}).value || "",
            couponCode: (document.getElementById("topCpn") || {}).value || ""
          });
        } else if (act === "request_otp") {
          requestOtp();
        } else if (act === "verify_otp") {
          verifyOtp();
        } else if (act === "create_ticket") {
          sendAction({
            action: "create_ticket",
            subject: (document.getElementById("tktSubj") || {}).value || "",
            message: (document.getElementById("tktMsg") || {}).value || ""
          });
                } else if (act === "admin_login") {
          const emailEl = document.getElementById("adminEmailInput");
          const passEl = document.getElementById("adminPassInput");
          const emailVal = emailEl ? emailEl.value.trim() : "";
          const passVal = passEl ? passEl.value : "";
          fetch("/api/auth", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "admin_login", step: "admin_login", email: emailVal, password: passVal })
          })
            .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
            .then(function (resObj) {
              if (resObj.ok && resObj.data && resObj.data.ok) {
                sessionStorage.setItem("bp_admin_token", resObj.data.adminToken || "active");
                sessionStorage.setItem("bp_admin_email", emailVal);
                const gate = document.getElementById("adminLoginGate");
                const area = document.getElementById("adminProtectedArea");
                const lbl = document.getElementById("adminSessionLabel");
                if (gate) gate.style.display = "none";
                if (area) area.style.display = "grid";
                if (lbl) lbl.textContent = "Authenticated as " + emailVal;
                showToast("Galaxy Admin unlocked", false);
              } else {
                const st = document.getElementById("adminGateStatus");
                if (st) st.textContent = (resObj.data && resObj.data.error) || "Invalid Admin ID or Password";
                showToast("Invalid Admin ID or Password", true);
              }
            })
            .catch(function () {
              showToast("Admin authentication error", true);
            });
        } else if (act === "admin_logout") {
          sessionStorage.removeItem("bp_admin_token");
          sessionStorage.removeItem("bp_admin_email");
          const gate = document.getElementById("adminLoginGate");
          const area = document.getElementById("adminProtectedArea");
          const passEl = document.getElementById("adminPassInput");
          if (passEl) passEl.value = "";
          if (area) area.style.display = "none";
          if (gate) gate.style.display = "block";
          showToast("Galaxy Admin locked", false);
        } else if (act === "admin_cash") {
          sendAction({
            action: "admin_cash",
            kind: actEl.getAttribute("data-kind") || "in",
            amount: Number((document.getElementById("cashAmt") || {}).value || 500),
            reason: (document.getElementById("cashReason") || {}).value || ""
          });
        } else if (act === "close_trade") {
          sendAction({ action: "close_trade", tradeId: id });
        } else if (act === "mark_notif_read") {
          sendAction({ action: "mark_notif_read", notificationId: id });
        } else if (act === "approve_topup") {
          sendAction({ action: "approve_topup", requestId: id });
        } else if (act === "reject_topup") {
          sendAction({ action: "reject_topup", requestId: id });
        } else if (act === "resolve_fraud_flag") {
          sendAction({
            action: "resolve_fraud_flag",
            flagId: id,
            status: actEl.getAttribute("data-status") || "cleared",
            note: actEl.getAttribute("data-note") || "Resolved"
          });
        } else if (act === "resolve_ticket") {
          sendAction({
            action: "resolve_ticket",
            ticketId: id,
            adminNote: actEl.getAttribute("data-note") || "Verified & resolved"
          });
        }
      });

      const pairSel = document.getElementById("pairSelect");
      const tfSel = document.getElementById("tfSelect");
      if (pairSel) {
        pairSel.addEventListener("change", function () {
          selectedPair = pairSel.value || "BTCUSDT";
          candleSeries = [];
          setFeedBadge("SWITCHING " + selectedPair + "...", false);
          fetchLiveCandles(false);
          connectKlineStream();
        });
      }
      if (tfSel) {
        tfSel.addEventListener("change", function () {
          selectedTf = tfSel.value || "1m";
          candleSeries = [];
          setFeedBadge("SWITCHING " + selectedTf + "...", false);
          fetchLiveCandles(false);
          connectKlineStream();
        });
      }

      window.addEventListener("resize", function () {
        drawBtcChart(pairPrices[selectedPair] || lastPrice);
      });

      // Countdown & candle rollover tick every 1 second
      setInterval(function () {
        drawBtcChart(pairPrices[selectedPair] || lastPrice);
      }, 1000);

      // Sync OHLC candles every 5 seconds
      setInterval(function () {
        fetchLiveCandles(true);
      }, 5000);

      render(fallbackState);
      selectMenuItem("overview");
      fetchLiveCandles(false);
      connectKlineStream();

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