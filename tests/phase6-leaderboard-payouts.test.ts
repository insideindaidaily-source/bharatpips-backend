import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { computeDerivedLedgerBalance, type LedgerEntryRecord } from "../src/wallet-ledger.ts";
import {
  isLeaderboardFrozen,
  computeCompetitionLeaderboard,
  declareCompetitionResultsAndFulfillPrizes,
  type PrizeFulfillmentRecord,
} from "../src/leaderboard-payouts.ts";

describe("Phase 5 Leaderboard, Freeze Window & Prize Payouts", () => {
  it("enforces freeze window and deterministic tie-breakers", () => {
    const endAt = 1000000;
    assert.equal(
      isLeaderboardFrozen({ competitionStatus: "live", endAtMs: endAt, freezeMinutes: 5, nowMs: 800000 }),
      true
    );
    assert.equal(
      isLeaderboardFrozen({ competitionStatus: "results_declared", endAtMs: endAt, freezeMinutes: 5, nowMs: 800000 }),
      false
    );

    const ranked = computeCompetitionLeaderboard([
      {
        accountId: "a1",
        profileId: "u1",
        displayName: "Trader One",
        startingBalance: 100000n,
        equity: 110000n,
        maxDrawdownPctUsed: 3.5,
        tradesCount: 4,
        lastTradeCloseAtMs: 5000,
        state: "active",
      },
      {
        accountId: "a2",
        profileId: "u2",
        displayName: "Trader Two",
        startingBalance: 100000n,
        equity: 110000n,
        maxDrawdownPctUsed: 1.2,
        tradesCount: 2,
        lastTradeCloseAtMs: 6000,
        state: "active",
      },
      {
        accountId: "a3",
        profileId: "u3",
        displayName: "Breached Trader",
        startingBalance: 100000n,
        equity: 120000n,
        maxDrawdownPctUsed: 9.9,
        tradesCount: 10,
        lastTradeCloseAtMs: 4000,
        state: "breached",
      },
    ]);

    assert.equal(ranked[0].profileId, "u2");
    assert.equal(ranked[1].profileId, "u1");
    assert.equal(ranked[2].profileId, "u3");
  });

  it("credits BPC prizes idempotently and creates non-BPC fulfillment rows", () => {
    const ledger: LedgerEntryRecord[] = [];
    const fulfillments: PrizeFulfillmentRecord[] = [];

    const ranked = computeCompetitionLeaderboard([
      {
        accountId: "a2",
        profileId: "u2",
        displayName: "Trader Two",
        startingBalance: 100000n,
        equity: 115000n,
        maxDrawdownPctUsed: 1.0,
        tradesCount: 5,
        lastTradeCloseAtMs: 5000,
        state: "passed",
      },
    ]);

    const res1 = declareCompetitionResultsAndFulfillPrizes({
      competitionId: "comp-10",
      prizeMode: "fixed",
      totalPoolBpc: 0n,
      prizeTiers: [{ rankFrom: 1, rankTo: 1, fixedAmount: 5000n, prizeDescription: "Funded Account + Trophy" }],
      rankedRows: ranked,
      entryMapByProfile: { u2: { entryId: "ent-2", whatsappNumber: "+919999999999" } },
      ledger,
      fulfillments,
    });
    assert.equal(res1.creditedCount, 1);
    assert.equal(res1.fulfillmentCount, 1);
    assert.equal(computeDerivedLedgerBalance(ledger, "u2"), 5000n);

    const res2 = declareCompetitionResultsAndFulfillPrizes({
      competitionId: "comp-10",
      prizeMode: "fixed",
      totalPoolBpc: 0n,
      prizeTiers: [{ rankFrom: 1, rankTo: 1, fixedAmount: 5000n, prizeDescription: "Funded Account + Trophy" }],
      rankedRows: ranked,
      entryMapByProfile: { u2: { entryId: "ent-2", whatsappNumber: "+919999999999" } },
      ledger,
      fulfillments,
    });
    assert.equal(res2.creditedCount, 0);
    assert.equal(fulfillments.length, 1);
  });
});