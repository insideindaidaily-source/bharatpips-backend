export type TradeSide = "buy" | "sell";
export type TradeStatus = "open" | "closed";
export type AccountState = "active" | "passed" | "breached" | "funded";

export interface CompetitionTradingRules {
  dailyDdPct: number;
  maxDdPct: number;
  profitTargetPct: number;
  durationDays: number;
  allowedSymbols: readonly string[];
  allowedLeverages: readonly number[];
  minTradingDays: number;
  startingBalance: bigint;
}

export interface TradingAccountState {
  id: string;
  startingBalance: bigint;
  balance: bigint;
  equity: bigint;
  highWaterMark: bigint;
  dailyStartEquity: bigint;
  tradingDaysCount: number;
  state: AccountState;
  breachedAtMs: number | null;
  breachReason: string | null;
  warning80Sent: boolean;
}

export interface PositionRecord {
  id: string;
  accountId: string;
  symbol: string;
  side: TradeSide;
  qty: number;
  leverage: number;
  entryPrice: number;
  sl: number | null;
  tp: number | null;
  openAtMs: number;
  closeAtMs: number | null;
  closePrice: number | null;
  pnl: bigint | null;
  closeIdempotencyKey?: string;
  status: TradeStatus;
}

export function calculateRequiredMargin(
  notionalValueMinor: bigint,
  leverage: number
): bigint {
  const safeLev = leverage > 0 ? BigInt(leverage) : 1n;
  if (notionalValueMinor <= 0n) return 0n;
  return notionalValueMinor / safeLev;
}

export function calculateUnrealizedPnl(
  side: TradeSide,
  qty: number,
  entryPrice: number,
  currentPrice: number,
  contractMultiplier: number = 100
): bigint {
  const diff = side === "buy" ? currentPrice - entryPrice : entryPrice - currentPrice;
  const raw = diff * qty * contractMultiplier;
  return BigInt(Math.round(raw));
}

export function openTradePosition(params: {
  account: TradingAccountState;
  rules: CompetitionTradingRules;
  positions: PositionRecord[];
  symbol: string;
  side: TradeSide;
  qty: number;
  leverage: number;
  entryPrice: number;
  sl?: number | null;
  tp?: number | null;
  nowMs?: number;
}): { ok: boolean; error?: string; position?: PositionRecord } {
  const { account, rules, positions, symbol, side, qty, leverage, entryPrice } = params;
  const now = params.nowMs ?? Date.now();

  if (account.state !== "active") {
    return { ok: false, error: `Account is ${account.state}; cannot open new trades` };
  }
  if (!rules.allowedSymbols.includes(symbol)) {
    return { ok: false, error: `Symbol ${symbol} is not allowed in this competition` };
  }
  if (!rules.allowedLeverages.includes(leverage)) {
    return { ok: false, error: `Leverage 1:${leverage} is not allowed in this competition` };
  }
  if (qty <= 0 || entryPrice <= 0) {
    return { ok: false, error: "qty and entryPrice must be positive" };
  }

  const pos: PositionRecord = {
    id: `trd_${positions.length + 1}`,
    accountId: account.id,
    symbol,
    side,
    qty,
    leverage,
    entryPrice,
    sl: params.sl ?? null,
    tp: params.tp ?? null,
    openAtMs: now,
    closeAtMs: null,
    closePrice: null,
    pnl: null,
    status: "open",
  };
  positions.push(pos);
  return { ok: true, position: pos };
}

export function closeTradePositionIdempotent(params: {
  account: TradingAccountState;
  position: PositionRecord;
  closePrice: number;
  idempotencyKey: string;
  contractMultiplier?: number;
  nowMs?: number;
}): { ok: boolean; duplicate?: boolean; error?: string; pnl: bigint } {
  const { account, position, closePrice, idempotencyKey } = params;
  const now = params.nowMs ?? Date.now();
  const mult = params.contractMultiplier ?? 100;

  if (position.status === "closed" && position.closeIdempotencyKey === idempotencyKey) {
    return { ok: true, duplicate: true, pnl: position.pnl ?? 0n };
  }
  if (position.status !== "open") {
    return { ok: false, error: "Trade is already closed", pnl: position.pnl ?? 0n };
  }
  if (!idempotencyKey.trim()) {
    return { ok: false, error: "idempotencyKey is required for trade close", pnl: 0n };
  }

  const realized = calculateUnrealizedPnl(
    position.side,
    position.qty,
    position.entryPrice,
    closePrice,
    mult
  );

  position.status = "closed";
  position.closePrice = closePrice;
  position.closeAtMs = now;
  position.pnl = realized;
  position.closeIdempotencyKey = idempotencyKey.trim();

  account.balance = account.balance + realized;
  account.equity = account.balance;
  if (account.equity > account.highWaterMark) {
    account.highWaterMark = account.equity;
  }

  return { ok: true, duplicate: false, pnl: realized };
}

export function evaluateAccountRulesOnTick(params: {
  account: TradingAccountState;
  rules: CompetitionTradingRules;
  openPositions: PositionRecord[];
  markPrices: Record<string, number>;
  contractMultiplier?: number;
  nowMs?: number;
}): {
  state: AccountState;
  warning80Triggered: boolean;
  breached: boolean;
  passed: boolean;
  closedOpenCount: number;
} {
  const { account, rules, openPositions, markPrices } = params;
  const now = params.nowMs ?? Date.now();
  const mult = params.contractMultiplier ?? 100;

  let floatingPnl = 0n;
  for (const p of openPositions) {
    if (p.accountId === account.id && p.status === "open") {
      const px = markPrices[p.symbol] ?? p.entryPrice;
      floatingPnl += calculateUnrealizedPnl(p.side, p.qty, p.entryPrice, px, mult);
    }
  }

  account.equity = account.balance + floatingPnl;
  if (account.state === "active" && account.equity > account.highWaterMark) {
    account.highWaterMark = account.equity;
  }

  if (account.state !== "active") {
    return {
      state: account.state,
      warning80Triggered: false,
      breached: account.state === "breached",
      passed: account.state === "passed" || account.state === "funded",
      closedOpenCount: 0,
    };
  }

  const dailyMaxLossMinor =
    (account.dailyStartEquity * BigInt(Math.round(rules.dailyDdPct * 100))) / 10000n;
  const dailyLossMinor =
    account.dailyStartEquity > account.equity ? account.dailyStartEquity - account.equity : 0n;

  const maxDdLimitMinor =
    (account.highWaterMark * BigInt(Math.round(rules.maxDdPct * 100))) / 10000n;
  const maxDdLossMinor =
    account.highWaterMark > account.equity ? account.highWaterMark - account.equity : 0n;

  const dailyRatioPct =
    dailyMaxLossMinor > 0n ? Number((dailyLossMinor * 10000n) / dailyMaxLossMinor) / 100 : 0;
  const maxDdRatioPct =
    maxDdLimitMinor > 0n ? Number((maxDdLossMinor * 10000n) / maxDdLimitMinor) / 100 : 0;

  let warning80Triggered = false;
  if (!account.warning80Sent && (dailyRatioPct >= 80 || maxDdRatioPct >= 80)) {
    account.warning80Sent = true;
    warning80Triggered = true;
  }

  const hitDailyBreach = dailyMaxLossMinor > 0n && dailyLossMinor >= dailyMaxLossMinor;
  const hitMaxDdBreach = maxDdLimitMinor > 0n && maxDdLossMinor >= maxDdLimitMinor;

  if (hitDailyBreach || hitMaxDdBreach) {
    let closedOpenCount = 0;
    for (const p of openPositions) {
      if (p.accountId === account.id && p.status === "open") {
        const px = markPrices[p.symbol] ?? p.entryPrice;
        const realized = calculateUnrealizedPnl(p.side, p.qty, p.entryPrice, px, mult);
        p.status = "closed";
        p.closePrice = px;
        p.closeAtMs = now;
        p.pnl = realized;
        closedOpenCount += 1;
      }
    }
    account.balance = account.equity;
    account.state = "breached";
    account.breachedAtMs = now;
    account.breachReason = hitDailyBreach
      ? `Daily drawdown limit (${rules.dailyDdPct}%) breached`
      : `Max drawdown limit (${rules.maxDdPct}%) breached`;

    return {
      state: account.state,
      warning80Triggered,
      breached: true,
      passed: false,
      closedOpenCount,
    };
  }

  const targetGainMinor =
    (rules.startingBalance * BigInt(Math.round(rules.profitTargetPct * 100))) / 10000n;
  const netGainMinor = account.equity - rules.startingBalance;

  if (
    targetGainMinor > 0n &&
    netGainMinor >= targetGainMinor &&
    account.tradingDaysCount >= rules.minTradingDays
  ) {
    account.state = "passed";
    return {
      state: account.state,
      warning80Triggered,
      breached: false,
      passed: true,
      closedOpenCount: 0,
    };
  }

  return {
    state: account.state,
    warning80Triggered,
    breached: false,
    passed: false,
    closedOpenCount: 0,
  };
}