// scripts/test_breach_logic.js
// Run with: node scripts/test_breach_logic.js
const assert = require("assert");

function toCents(n) {
  return Math.round(Number(n || 0) * 100);
}

function evaluateBreachPure(acc, tradesToClose) {
  let status = String(acc.status || "active");
  let curCents = toCents(acc.current_balance);
  const startCents = toCents(acc.starting_balance);
  const dayStartCents = toCents(acc.day_start_equity);
  const dailyLimitCents = Math.round(startCents * (Number(acc.daily_drawdown_percent) / 100));
  const maxLimitCents = Math.round(startCents * (Number(acc.max_drawdown_percent) / 100));

  let breachCount = 0;
  let lastReason = null;

  for (const tr of tradesToClose) {
    // Row lock simulation: once breached, subsequent same-second trade close does not re-breach
    if (status === "breached") continue;
    curCents = curCents + toCents(tr.pnl);

    const dailyLoss = Math.max(0, dayStartCents - curCents);
    const totalLoss = Math.max(0, startCents - curCents);

    if (dailyLimitCents > 0 && dailyLoss >= dailyLimitCents) {
      status = "breached";
      curCents = 0;
      breachCount += 1;
      lastReason = `DAILY_DD (${tr.id})`;
    } else if (maxLimitCents > 0 && totalLoss >= maxLimitCents) {
      status = "breached";
      curCents = 0;
      breachCount += 1;
      lastReason = `MAX_DD (${tr.id})`;
    }
  }

  return { status, balanceCents: curCents, breachCount, lastReason };
}

// Case 1: Just under 3% ($300 on $10,000 -> -$299.99) => stays active
const c1 = evaluateBreachPure(
  { status: "active", starting_balance: 10000, current_balance: 10000, day_start_equity: 10000, daily_drawdown_percent: 3, max_drawdown_percent: 6 },
  [{ id: 101, pnl: -299.99 }]
);
assert.strictEqual(c1.status, "active");
assert.strictEqual(c1.balanceCents, 970001);

// Case 2: Exact daily drawdown limit (-$300.00 on $10,000 with 3%) => breached & balance 0
const c2 = evaluateBreachPure(
  { status: "active", starting_balance: 10000, current_balance: 10000, day_start_equity: 10000, daily_drawdown_percent: 3, max_drawdown_percent: 6 },
  [{ id: 102, pnl: -300.00 }]
);
assert.strictEqual(c2.status, "breached");
assert.strictEqual(c2.balanceCents, 0);
assert.strictEqual(c2.breachCount, 1);

// Case 3: Exact max drawdown limit (day_start higher so daily not hit, total loss = -$600.00 = 6%) => breached
const c3 = evaluateBreachPure(
  { status: "active", starting_balance: 10000, current_balance: 9600, day_start_equity: 9600, daily_drawdown_percent: 3, max_drawdown_percent: 6 },
  [{ id: 103, pnl: -200.00 }]
);
assert.strictEqual(c3.status, "breached");
assert.strictEqual(c3.balanceCents, 0);
assert.strictEqual(c3.breachCount, 1);

// Case 4: Two trades closing in the same second causing breach => only 1 breach event
const c4 = evaluateBreachPure(
  { status: "active", starting_balance: 10000, current_balance: 10000, day_start_equity: 10000, daily_drawdown_percent: 3, max_drawdown_percent: 6 },
  [{ id: 201, pnl: -200.00 }, { id: 202, pnl: -150.00 }]
);
assert.strictEqual(c4.status, "breached");
assert.strictEqual(c4.balanceCents, 0);
assert.strictEqual(c4.breachCount, 1);
assert.strictEqual(c4.lastReason, "DAILY_DD (202)");

console.log("ALL_BREACH_EDGE_CASES_PASSED");