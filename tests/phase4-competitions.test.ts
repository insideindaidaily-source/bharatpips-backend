import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendLedgerEntryIdempotent, type LedgerEntryRecord } from "../src/wallet-ledger.ts";
import {
  canTransitionCompetitionStatus,
  purchaseCompetitionEntry,
  promoteNextWaitlistedEntry,
  cancelUnderfilledCompetitionAndRefund,
  type CompetitionConfig,
  type CompetitionEntryRecord,
  type ScopedTradingAccount,
} from "../src/competitions.ts";

describe("Phase 3 Competitions Lifecycle, Atomic Purchase & Refunds", () => {
  it("enforces lifecycle state machine transitions", () => {
    assert.equal(canTransitionCompetitionStatus("draft", "upcoming"), true);
    assert.equal(canTransitionCompetitionStatus("upcoming", "live"), true);
    assert.equal(canTransitionCompetitionStatus("live", "ended"), true);
    assert.equal(canTransitionCompetitionStatus("ended", "results_declared"), true);
    assert.equal(canTransitionCompetitionStatus("draft", "live"), false);
    assert.equal(canTransitionCompetitionStatus("results_declared", "cancelled"), false);
  });

  it("handles atomic paid purchase, max entries limit, waitlist, and promotion", () => {
    const ledger: LedgerEntryRecord[] = [];
    appendLedgerEntryIdempotent(ledger, {
      walletProfileId: "u-1",
      type: "topup_credit",
      amount: 2000n,
      direction: "credit",
      idempotencyKey: "seed-u1",
    });
    appendLedgerEntryIdempotent(ledger, {
      walletProfileId: "u-2",
      type: "topup_credit",
      amount: 2000n,
      direction: "credit",
      idempotencyKey: "seed-u2",
    });

    const comp: CompetitionConfig = {
      id: "c-1",
      name: "Weekly Sprint",
      entryType: "paid",
      entryPrice: 500n,
      startingBalance: 100000n,
      status: "upcoming",
      isPublished: true,
      startAtMs: 50000,
      endAtMs: 90000,
      registrationDeadlineMs: 45000,
      maxParticipants: 1,
      waitlistEnabled: true,
      minParticipants: 2,
      maxEntriesPerUser: 1,
      freezeMinutes: 10,
    };

    const entries: CompetitionEntryRecord[] = [];
    const accounts: ScopedTradingAccount[] = [];

    const p1 = purchaseCompetitionEntry({
      competition: comp,
      profileId: "u-1",
      idempotencyKey: "buy-c1-u1",
      entries,
      accounts,
      ledger,
      nowMs: 10000,
    });
    assert.equal(p1.ok, true);
    assert.equal(p1.entry?.status, "active");
    assert.equal(p1.balance, 1500n);
    assert.equal(accounts.length, 1);

    const dupUser = purchaseCompetitionEntry({
      competition: comp,
      profileId: "u-1",
      idempotencyKey: "buy-c1-u1-2",
      entries,
      accounts,
      ledger,
      nowMs: 11000,
    });
    assert.equal(dupUser.ok, false);

    const p2 = purchaseCompetitionEntry({
      competition: comp,
      profileId: "u-2",
      idempotencyKey: "buy-c1-u2",
      entries,
      accounts,
      ledger,
      nowMs: 12000,
    });
    assert.equal(p2.ok, true);
    assert.equal(p2.entry?.status, "waitlisted");

    entries[0].status = "disqualified";
    const promoted = promoteNextWaitlistedEntry({
      competition: comp,
      entries,
      accounts,
      nowMs: 15000,
    });
    assert.equal(promoted?.profileId, "u-2");
    assert.equal(promoted?.status, "active");
    assert.equal(accounts.length, 2);
  });

  it("auto-cancels underfilled competition at startAt and refunds entries idempotently", () => {
    const ledger: LedgerEntryRecord[] = [];
    appendLedgerEntryIdempotent(ledger, {
      walletProfileId: "u-1",
      type: "topup_credit",
      amount: 1000n,
      direction: "credit",
      idempotencyKey: "seed-u1-r",
    });

    const comp: CompetitionConfig = {
      id: "c-2",
      name: "Min Fill Test",
      entryType: "paid",
      entryPrice: 400n,
      startingBalance: 50000n,
      status: "upcoming",
      isPublished: true,
      startAtMs: 20000,
      endAtMs: 60000,
      registrationDeadlineMs: 19000,
      maxParticipants: 10,
      waitlistEnabled: false,
      minParticipants: 3,
      maxEntriesPerUser: 2,
      freezeMinutes: 0,
    };

    const entries: CompetitionEntryRecord[] = [];
    const accounts: ScopedTradingAccount[] = [];
    purchaseCompetitionEntry({
      competition: comp,
      profileId: "u-1",
      idempotencyKey: "buy-c2-u1",
      entries,
      accounts,
      ledger,
      nowMs: 5000,
    });

    const refund1 = cancelUnderfilledCompetitionAndRefund({
      competition: comp,
      entries,
      ledger,
      nowMs: 25000,
    });
    assert.equal(refund1.cancelled, true);
    assert.equal(refund1.refundedCount, 1);

    const refund2 = cancelUnderfilledCompetitionAndRefund({
      competition: comp,
      entries,
      ledger,
      nowMs: 26000,
    });
    assert.equal(refund2.cancelled, false);
    assert.equal(refund2.refundedCount, 0);
  });
});