import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  calculateRequiredMargin,
  openTradePosition,
  closeTradePositionIdempotent,
  evaluateAccountRulesOnTick,
  type CompetitionTradingRules,
  type TradingAccountState,
  type PositionRecord,
} from "../src/trading-rules.ts";

describe("Phase 4 Server-Side Rules Engine & Trades", () => {
  it("calculates leverage margin, triggers 80% warning, and breaches + closes open trades", () => {
    assert.equal(calculateRequiredMargin(100000n, 10), 10000n);
    assert.equal(calculateRequiredMargin(100000n, 100), 1000n);

    const rules: CompetitionTradingRules = {
      dailyDdPct: 5,
      maxDdPct: 10,
      profitTargetPct: 10,
      durationDays: 14,
      allowedSymbols: ["BTCUSD"],
      allowedLeverages: [1, 10, 50, 100],
      minTradingDays: 2,
      startingBalance: 100000n,
    };

    const account: TradingAccountState = {
      id: "acc-1",
      startingBalance: 100000n,
      balance: 100000n,
      equity: 100000n,
      highWaterMark: 100000n,
      dailyStartEquity: 100000n,
      tradingDaysCount: 1,
      state: "active",
      breachedAtMs: null,
      breachReason: null,
      warning80Sent: false,
    };

    const positions: PositionRecord[] = [];
    const opened = openTradePosition({
      account,
      rules,
      positions,
      symbol: "BTCUSD",
      side: "buy",
      qty: 1,
      leverage: 50,
      entryPrice: 100,
      nowMs: 1000,
    });
    assert.equal(opened.ok, true);

    // Daily DD limit = 5000; 80% of 5000 = 4000 loss (price 100 -> 60 => -4000)
    const warnEval = evaluateAccountRulesOnTick({
      account,
      rules,
      openPositions: positions,
      markPrices: { BTCUSD: 60 },
      nowMs: 2000,
    });
    assert.equal(warnEval.warning80Triggered, true);
    assert.equal(warnEval.breached, false);
    assert.equal(account.state, "active");

    // Daily DD breach at 5000 loss (price 100 -> 50 => -5000)
    const breachEval = evaluateAccountRulesOnTick({
      account,
      rules,
      openPositions: positions,
      markPrices: { BTCUSD: 50 },
      nowMs: 3000,
    });
    assert.equal(breachEval.breached, true);
    assert.equal(breachEval.closedOpenCount, 1);
    assert.equal(account.state, "breached");
    assert.equal(positions[0].status, "closed");
  });

  it("marks account passed when profit target and min trading days are met, and keeps trade close idempotent", () => {
    const rules: CompetitionTradingRules = {
      dailyDdPct: 5,
      maxDdPct: 10,
      profitTargetPct: 10,
      durationDays: 14,
      allowedSymbols: ["BTCUSD"],
      allowedLeverages: [1, 10],
      minTradingDays: 2,
      startingBalance: 100000n,
    };

    const account: TradingAccountState = {
      id: "acc-2",
      startingBalance: 100000n,
      balance: 100000n,
      equity: 100000n,
      highWaterMark: 100000n,
      dailyStartEquity: 100000n,
      tradingDaysCount: 2,
      state: "active",
      breachedAtMs: null,
      breachReason: null,
      warning80Sent: false,
    };

    const positions: PositionRecord[] = [];
    const pos = openTradePosition({
      account,
      rules,
      positions,
      symbol: "BTCUSD",
      side: "buy",
      qty: 1,
      leverage: 10,
      entryPrice: 100,
    }).position!;

    const c1 = closeTradePositionIdempotent({
      account,
      position: pos,
      closePrice: 200,
      idempotencyKey: "close-1",
    });
    assert.equal(c1.ok, true);
    assert.equal(c1.pnl, 10000n);

    const c2 = closeTradePositionIdempotent({
      account,
      position: pos,
      closePrice: 200,
      idempotencyKey: "close-1",
    });
    assert.equal(c2.duplicate, true);
    assert.equal(account.balance, 110000n);

    const passEval = evaluateAccountRulesOnTick({
      account,
      rules,
      openPositions: positions,
      markPrices: { BTCUSD: 200 },
    });
    assert.equal(passEval.passed, true);
    assert.equal(account.state, "passed");
  });
});