import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { BP_DESIGN_TOKENS } from "./foundation.ts";
import { resolveBrandLogoSpec } from "./branding.ts";
import {
  appendLedgerEntryIdempotent,
  computeDerivedLedgerBalance,
  applyCouponDiscount,
  type LedgerEntryRecord,
} from "./wallet-ledger.ts";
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

const port = Number(process.env.PORT || 5000);
const userId = "trader-001";
const adminId = "super-admin-001";

const ledger: LedgerEntryRecord[] = [];
const audits: AdminAuditRecord[] = [];
const topupRequests: TopupRequestRecord[] = [];
const utrRegistry = new Set<string>();
const coupons: CouponRecord[] = [
  {
    id: "cpn-welcome",
    code: "BHARAT20",
    active: true,
    type: "percent",
    value: 20n,
    usageLimit: 100,
    usedCount: 0,
    expiresAtMs: null,
  },
];

appendLedgerEntryIdempotent(ledger, {
  walletProfileId: userId,
  type: "topup_credit",
  amount: 2500n,
  direction: "credit",
  idempotencyKey: "seed-initial-2500",
  note: "Initial BPC balance",
});

const competition: CompetitionConfig = {
  id: "comp-btc-sprint",
  name: "BharatPips BTC Pro Sprint",
  entryType: "paid",
  entryPrice: 500n,
  startingBalance: 100000n,
  status: "upcoming",
  isPublished: true,
  startAtMs: Date.now() + 3600_000,
  endAtMs: Date.now() + 86400_000,
  registrationDeadlineMs: Date.now() + 3000_000,
  maxParticipants: 50,
  waitlistEnabled: true,
  minParticipants: 1,
  maxEntriesPerUser: 2,
  freezeMinutes: 15,
};

const compRules: CompetitionTradingRules = {
  dailyDdPct: 5,
  maxDdPct: 10,
  profitTargetPct: 10,
  durationDays: 7,
  allowedSymbols: ["BTCUSD"],
  allowedLeverages: [1, 10, 50, 100],
  minTradingDays: 1,
  startingBalance: 100000n,
};

const compEntries: CompetitionEntryRecord[] = [];
const scopedAccounts: ScopedTradingAccount[] = [];
const accountStates: Record<string, TradingAccountState> = {};
const positions: PositionRecord[] = [];
let btcPrice = 95000;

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

function getFullState() {
  const balance = computeDerivedLedgerBalance(ledger, userId);
  const activeAcc = Object.values(accountStates)[0] || null;
  if (activeAcc) {
    evaluateAccountRulesOnTick({
      account: activeAcc,
      rules: compRules,
      openPositions: positions,
      markPrices: { BTCUSD: btcPrice },
      contractMultiplier: 1,
    });
  }

  const candidates = Object.values(accountStates).map((a) => ({
    accountId: a.id,
    profileId: userId,
    displayName: "Dharmesh (You)",
    startingBalance: a.startingBalance,
    equity: a.equity,
    maxDrawdownPctUsed:
      a.highWaterMark > a.equity
        ? Number(((a.highWaterMark - a.equity) * 10000n) / a.highWaterMark) / 100
        : 0,
    tradesCount: positions.filter((p) => p.accountId === a.id).length,
    lastTradeCloseAtMs: Date.now(),
    state: a.state,
  }));

  candidates.push({
    accountId: "acc-rival-1",
    profileId: "rival-1",
    displayName: "Aarav FX",
    startingBalance: 100000n,
    equity: 104200n,
    maxDrawdownPctUsed: 1.4,
    tradesCount: 3,
    lastTradeCloseAtMs: Date.now() - 5000,
    state: "active",
  });

  const leaderboard = computeCompetitionLeaderboard(candidates).map((r) => ({
    ...r,
  }));

  return {
    ok: true,
    phase: 5,
    tokens: BP_DESIGN_TOKENS,
    logo: resolveBrandLogoSpec(),
    btcPrice,
    wallet: {
      profileId: userId,
      balanceBpc: balance.toString(),
      ledger: ledger.slice().reverse().map((e) => ({
        id: e.id,
        type: e.type,
        direction: e.direction,
        amount: e.amount.toString(),
        balanceAfter: e.balanceAfter.toString(),
        note: e.note,
      })),
    },
    coupons: coupons.map((c) => ({
      id: c.id,
      code: c.code,
      type: c.type,
      value: c.value.toString(),
      usedCount: c.usedCount,
      active: c.active,
    })),
    topupRequests: topupRequests.slice().reverse().map((r) => ({
      id: r.id,
      utr: r.utr,
      claimedAmount: r.claimedAmount.toString(),
      approvedAmount: r.approvedAmount ? r.approvedAmount.toString() : null,
      status: r.status,
      duplicateFlag: r.duplicateFlag,
    })),
    competition: {
      id: competition.id,
      name: competition.name,
      entryPrice: competition.entryPrice.toString(),
      startingBalance: competition.startingBalance.toString(),
      entriesCount: compEntries.length,
      rules: {
        dailyDdPct: compRules.dailyDdPct,
        maxDdPct: compRules.maxDdPct,
        profitTargetPct: compRules.profitTargetPct,
        allowedLeverages: compRules.allowedLeverages,
      },
    },
    tradingAccount: activeAcc
      ? {
          id: activeAcc.id,
          state: activeAcc.state,
          balance: activeAcc.balance.toString(),
          equity: activeAcc.equity.toString(),
          highWaterMark: activeAcc.highWaterMark.toString(),
          dailyStartEquity: activeAcc.dailyStartEquity.toString(),
          warning80Sent: activeAcc.warning80Sent,
          breachReason: activeAcc.breachReason,
        }
      : null,
    positions: positions.slice().reverse().map((p) => ({
      id: p.id,
      symbol: p.symbol,
      side: p.side,
      qty: p.qty,
      leverage: p.leverage,
      entryPrice: p.entryPrice,
      closePrice: p.closePrice,
      pnl: p.pnl !== null ? p.pnl.toString() : null,
      status: p.status,
    })),
    leaderboard,
    audits: audits.slice().reverse(),
  };
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || "/").split("?")[0];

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

  if (urlPath === "/api/preview-state" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(getFullState()));
    return;
  }

  if (urlPath === "/api/action" && req.method === "POST") {
    const body = await readJsonBody(req);
    const action = String(body.action || "");
    let result: Record<string, unknown> = { ok: true };

    if (action === "submit_topup") {
      const amt = BigInt(Math.max(1, Number(body.amount || 1000)));
      const utr = String(body.utr || `UTR${Date.now()}`);
      const code = String(body.couponCode || "").trim().toUpperCase();
      const cpn = coupons.find((c) => c.code === code && c.active);
      const payable = cpn ? applyCouponDiscount(amt, cpn) : amt;
      const r = submitTopupRequest(topupRequests, utrRegistry, {
        id: `top_${topupRequests.length + 1}`,
        profileId: userId,
        claimedAmount: payable,
        utr,
        couponId: cpn?.id ?? null,
      });
      result = { ok: r.ok, error: r.error };
    } else if (action === "approve_topup") {
      const reqId = String(body.requestId || "");
      const target = topupRequests.find((t) => t.id === reqId);
      if (!target) {
        result = { ok: false, error: "Topup request not found" };
      } else {
        const cpn = coupons.find((c) => c.id === target.couponId);
        const r = approveTopupRequest({
          request: target,
          approvedAmount: target.claimedAmount,
          idempotencyKey: `approve_${target.id}`,
          reviewedByAdminId: adminId,
          ledger,
          audits,
          coupon: cpn,
        });
        result = { ok: r.ok, error: r.error };
      }
    } else if (action === "reject_topup") {
      const reqId = String(body.requestId || "");
      const target = topupRequests.find((t) => t.id === reqId);
      if (!target) {
        result = { ok: false, error: "Topup request not found" };
      } else {
        const cpn = coupons.find((c) => c.id === target.couponId);
        const r = rejectTopupRequest({
          request: target,
          reason: "Invalid UTR screenshot",
          reviewedByAdminId: adminId,
          ledger,
          audits,
          coupon: cpn,
        });
        result = { ok: r.ok, error: r.error };
      }
    } else if (action === "admin_cash") {
      const dir = body.kind === "out" ? "admin_cash_out" : "admin_cash_in";
      const amt = BigInt(Math.max(1, Number(body.amount || 500)));
      const r = adminCashMove({
        action: dir,
        targetProfileId: userId,
        amount: amt,
        reason: String(body.reason || "Admin console adjustment"),
        idempotencyKey: `cash_${Date.now()}`,
        adminId,
        ledger,
        audits,
      });
      result = { ok: r.ok, error: r.error };
    } else if (action === "join_competition") {
      const r = purchaseCompetitionEntry({
        competition,
        profileId: userId,
        idempotencyKey: `join_${competition.id}_${compEntries.length + 1}`,
        entries: compEntries,
        accounts: scopedAccounts,
        ledger,
      });
      if (r.ok && r.account) {
        accountStates[r.account.id] = {
          id: r.account.id,
          startingBalance: competition.startingBalance,
          balance: r.account.balance,
          equity: r.account.equity,
          highWaterMark: r.account.highWaterMark,
          dailyStartEquity: r.account.dailyStartEquity,
          tradingDaysCount: 1,
          state: "active",
          breachedAtMs: null,
          breachReason: null,
          warning80Sent: false,
        };
      }
      result = { ok: r.ok, error: r.error };
    } else if (action === "open_trade") {
      const acc = Object.values(accountStates)[0];
      if (!acc) {
        result = { ok: false, error: "Join the competition first to get a trading account" };
      } else {
        const side = body.side === "sell" ? "sell" : "buy";
        const leverage = Number(body.leverage || 10);
        const qty = Number(body.qty || 1);
        const r = openTradePosition({
          account: acc,
          rules: compRules,
          positions,
          symbol: "BTCUSD",
          side,
          qty,
          leverage,
          entryPrice: btcPrice,
        });
        result = { ok: r.ok, error: r.error };
      }
    } else if (action === "close_trade") {
      const acc = Object.values(accountStates)[0];
      const pos = positions.find((p) => p.id === String(body.tradeId || ""));
      if (!acc || !pos) {
        result = { ok: false, error: "Open trade not found" };
      } else {
        const r = closeTradePositionIdempotent({
          account: acc,
          position: pos,
          closePrice: btcPrice,
          idempotencyKey: `close_${pos.id}`,
          contractMultiplier: 1,
        });
        evaluateAccountRulesOnTick({
          account: acc,
          rules: compRules,
          openPositions: positions,
          markPrices: { BTCUSD: btcPrice },
          contractMultiplier: 1,
        });
        result = { ok: r.ok, error: r.error };
      }
    } else if (action === "move_price") {
      const delta = Number(body.delta || 0);
      btcPrice = Math.max(1000, btcPrice + delta);
      result = { ok: true, btcPrice };
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ...result, state: getFullState() }));
    return;
  }

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>BharatPips — Interactive Local Preview (Phases 1–5)</title>
  <style>
    :root { --bg:#0B0E11; --card:#131820; --border:#242C38; --text:#F8FAFC; --muted:#94A3B8; --emerald:#10B981; --crimson:#EF4444; --amber:#F59E0B; --indigo:#6366F1; --galaxy:#070B1A; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); }
    .topbar { display:flex; justify-content:space-between; align-items:center; padding:14px 22px; background:#0F141C; border-bottom:1px solid var(--border); position:sticky; top:0; z-index:10; }
    .tabs { display:flex; gap:8px; }
    button { background:#1B2230; color:var(--text); border:1px solid var(--border); border-radius:8px; padding:8px 13px; cursor:pointer; font-weight:600; transition:all .15s ease; }
    button:hover { border-color:#3B82F6; transform:translateY(-1px); }
    button.primary { background:var(--emerald); color:#04130D; border-color:var(--emerald); }
    button.danger { background:var(--crimson); color:#fff; border-color:var(--crimson); }
    button.galaxy { background:linear-gradient(135deg,#312E81,#1E1B4B); border-color:#6366F1; }
    .wrap { max-width:1200px; margin:0 auto; padding:20px; display:grid; gap:16px; }
    .grid2 { display:grid; grid-template-columns:repeat(auto-fit,minmax(340px,1fr)); gap:16px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:18px; }
    .admin-card { background:radial-gradient(circle at top right, #17153B 0%, var(--galaxy) 70%); border:1px solid #312E81; border-radius:14px; padding:18px; }
    .num { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-variant-numeric: tabular-nums; }
    .muted { color:var(--muted); font-size:13px; }
    .pill { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; font-weight:700; background:#1E293B; }
    input, select { background:#0B0E11; color:var(--text); border:1px solid var(--border); border-radius:8px; padding:8px 10px; }
    table { width:100%; border-collapse:collapse; font-size:13px; }
    th, td { text-align:left; padding:8px 6px; border-bottom:1px solid var(--border); }
    .banner { padding:10px 14px; border-radius:10px; background:#1E293B; font-size:13px; display:none; }
  </style>
</head>
<body>
  <div class="topbar">
    <div style="display:flex;align-items:center;gap:12px;">
      <img src="/logo.png" alt="BharatPips" style="height:34px;width:auto;" onerror="this.style.display='none'" />
      <div>
        <div style="font-weight:700;">BharatPips Interactive Workspace</div>
        <div class="muted">Phases 1–5 Live Engine (Wallet, UTR Topups, Competitions, Trading Rules, Leaderboard)</div>
      </div>
    </div>
    <div class="tabs">
      <button onclick="switchMode('user')">Trader Terminal</button>
      <button class="galaxy" onclick="switchMode('admin')">Galaxy Admin Console</button>
    </div>
  </div>

  <div class="wrap">
    <div id="msg" class="banner"></div>

    <div id="userView" class="grid2">
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <h3 style="margin:0;">1. BPC Wallet &amp; Add Funds (UTR)</h3>
          <span class="pill num" id="balPill">0 BPC</span>
        </div>
        <p class="muted">Coupons supported (try <b>BHARAT20</b> for 20% off). Duplicate UTRs auto-flag in Admin.</p>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;">
          <input id="topAmt" type="number" value="1000" placeholder="BPC Amount" style="width:110px;" />
          <input id="topUtr" type="text" placeholder="UTR e.g. UTR90812" style="width:150px;" />
          <input id="topCpn" type="text" placeholder="Coupon (BHARAT20)" style="width:140px;" />
          <button class="primary" onclick="submitTopup()">Submit Topup</button>
        </div>
        <table>
          <thead><tr><th>Type</th><th>Dir</th><th>Amount</th><th>After</th><th>Note</th></tr></thead>
          <tbody id="ledgerBody"></tbody>
        </table>
      </div>

      <div class="card">
        <h3 style="margin-top:0;">2. Competitions &amp; Scoped Account</h3>
        <div id="compBox" class="muted">Loading...</div>
        <div style="margin-top:12px;">
          <button class="primary" onclick="act({action:'join_competition'})">Join Competition (500 BPC)</button>
        </div>
        <div id="accBox" style="margin-top:14px;"></div>
      </div>

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <h3 style="margin:0;">3. BTCUSD Execution &amp; Rules Engine</h3>
          <span class="pill num" id="btcPill">$95,000</span>
        </div>
        <p class="muted">Simulate market ticks to test live P&amp;L, 80% drawdown warning, and auto-breach.</p>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;">
          <button onclick="act({action:'move_price',delta:1500})">BTC +$1,500</button>
          <button onclick="act({action:'move_price',delta:-1500})">BTC -$1,500</button>
          <button onclick="act({action:'move_price',delta:-4500})">Crash -$4,500 (DD Test)</button>
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;">
          <select id="levSel">
            <option value="1">1:1</option>
            <option value="10" selected>1:10</option>
            <option value="50">1:50</option>
            <option value="100">1:100</option>
          </select>
          <input id="qtyInp" type="number" value="1" min="1" style="width:80px;" />
          <button class="primary" onclick="openTrade('buy')">BUY BTCUSD</button>
          <button class="danger" onclick="openTrade('sell')">SELL BTCUSD</button>
        </div>
        <table>
          <thead><tr><th>ID</th><th>Side</th><th>Lev</th><th>Entry</th><th>P&amp;L</th><th>Status</th></tr></thead>
          <tbody id="posBody"></tbody>
        </table>
      </div>

      <div class="card">
        <h3 style="margin-top:0;">4. Live Competition Leaderboard</h3>
        <table>
          <thead><tr><th>Rank</th><th>Trader</th><th>Return %</th><th>Max DD %</th><th>State</th></tr></thead>
          <tbody id="lbBody"></tbody>
        </table>
      </div>
    </div>

    <div id="adminView" class="grid2" style="display:none;">
      <div class="admin-card">
        <h3 style="margin-top:0;">Galaxy Admin — Pending UTR Topups</h3>
        <table>
          <thead><tr><th>ID</th><th>UTR</th><th>Claimed</th><th>Dup?</th><th>Status</th><th>Action</th></tr></thead>
          <tbody id="adminTopupBody"></tbody>
        </table>
      </div>

      <div class="admin-card">
        <h3 style="margin-top:0;">Galaxy Admin — Cash-In / Cash-Out &amp; Audit Log</h3>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;">
          <input id="cashAmt" type="number" value="500" style="width:110px;" />
          <input id="cashReason" type="text" value="Manual BPC credit" style="width:180px;" />
          <button class="primary" onclick="adminCash('in')">Cash In</button>
          <button class="danger" onclick="adminCash('out')">Cash Out</button>
        </div>
        <table>
          <thead><tr><th>Action</th><th>Reason</th></tr></thead>
          <tbody id="auditBody"></tbody>
        </table>
      </div>
    </div>
  </div>

  <script>
    function showMsg(text, isErr) {
      const el = document.getElementById("msg");
      el.style.display = "block";
      el.style.border = isErr ? "1px solid #EF4444" : "1px solid #10B981";
      el.textContent = text;
    }
    function switchMode(m) {
      document.getElementById("userView").style.display = m === "user" ? "grid" : "none";
      document.getElementById("adminView").style.display = m === "admin" ? "grid" : "none";
    }
    async function act(payload) {
      const res = await fetch("/api/action", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!data.ok && data.error) showMsg(data.error, true);
      else if (payload.action) showMsg("Action applied: " + payload.action, false);
      if (data.state) render(data.state);
    }
    function submitTopup() {
      act({
        action: "submit_topup",
        amount: Number(document.getElementById("topAmt").value || 1000),
        utr: document.getElementById("topUtr").value || ("UTR" + Math.floor(Math.random()*90000+10000)),
        couponCode: document.getElementById("topCpn").value
      });
    }
    function openTrade(side) {
      act({
        action: "open_trade",
        side,
        leverage: Number(document.getElementById("levSel").value),
        qty: Number(document.getElementById("qtyInp").value || 1)
      });
    }
    function adminCash(kind) {
      act({
        action: "admin_cash",
        kind,
        amount: Number(document.getElementById("cashAmt").value || 500),
        reason: document.getElementById("cashReason").value
      });
    }
    function render(s) {
      document.getElementById("balPill").textContent = s.wallet.balanceBpc + " BPC";
      document.getElementById("btcPill").textContent = "$" + Number(s.btcPrice).toLocaleString();
      document.getElementById("ledgerBody").innerHTML = s.wallet.ledger.map(e =>
        \`<tr><td>\${e.type}</td><td>\${e.direction}</td><td class="num">\${e.amount}</td><td class="num">\${e.balanceAfter}</td><td class="muted">\${e.note || ""}</td></tr>\`
      ).join("");

      document.getElementById("compBox").innerHTML =
        \`<b>\${s.competition.name}</b> • Entry: <span class="num">\${s.competition.entryPrice} BPC</span> • Start Capital: <span class="num">\${s.competition.startingBalance}</span> • Daily DD: \${s.competition.rules.dailyDdPct}% • Max DD: \${s.competition.rules.maxDdPct}%\`;

      document.getElementById("accBox").innerHTML = s.tradingAccount
        ? \`<div class="pill">Account: \${s.tradingAccount.state.toUpperCase()}</div> <span class="num">Equity: \${s.tradingAccount.equity}</span> | <span class="num">Balance: \${s.tradingAccount.balance}</span> \${s.tradingAccount.warning80Sent ? "<span style='color:#F59E0B'>[80% DD Warning]</span>" : ""} \${s.tradingAccount.breachReason ? "<div style='color:#EF4444;margin-top:6px;'>" + s.tradingAccount.breachReason + "</div>" : ""}\`
        : \`<span class="muted">No active competition account yet. Click Join Competition above.</span>\`;

      document.getElementById("posBody").innerHTML = s.positions.map(p =>
        \`<tr><td class="num">\${p.id}</td><td>\${p.side.toUpperCase()}</td><td class="num">1:\${p.leverage}</td><td class="num">\${p.entryPrice}</td><td class="num">\${p.pnl ?? "open"}</td><td>\${p.status === "open" ? \`<button onclick="act({action:'close_trade',tradeId:'\${p.id}'})">Close</button>\` : p.status}</td></tr>\`
      ).join("");

      document.getElementById("lbBody").innerHTML = s.leaderboard.map(r =>
        \`<tr><td class="num">#\${r.rank}</td><td>\${r.displayName}</td><td class="num">\${r.pnlPct.toFixed(2)}%</td><td class="num">\${r.maxDrawdownPctUsed.toFixed(2)}%</td><td>\${r.state}</td></tr>\`
      ).join("");

      document.getElementById("adminTopupBody").innerHTML = s.topupRequests.map(t =>
        \`<tr><td class="num">\${t.id}</td><td class="num">\${t.utr}</td><td class="num">\${t.claimedAmount} BPC</td><td>\${t.duplicateFlag ? "<span style='color:#EF4444'>YES</span>" : "No"}</td><td>\${t.status}</td><td>\${t.status === "pending" ? \`<button class="primary" onclick="act({action:'approve_topup',requestId:'\${t.id}'})">Approve</button> <button class="danger" onclick="act({action:'reject_topup',requestId:'\${t.id}'})">Reject</button>\` : "-"}</td></tr>\`
      ).join("");

      document.getElementById("auditBody").innerHTML = s.audits.map(a =>
        \`<tr><td>\${a.action}</td><td class="muted">\${a.reason}</td></tr>\`
      ).join("");
    }
    fetch("/api/preview-state").then(r => r.json()).then(render);
  </script>
</body>
</html>`;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`BharatPips interactive preview running on http://localhost:${port}`);
});