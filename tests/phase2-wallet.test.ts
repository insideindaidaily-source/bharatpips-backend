import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeDerivedLedgerBalance,
  appendLedgerEntryIdempotent,
  applyCouponDiscount,
  type LedgerEntryRecord,
} from "../src/wallet-ledger.ts";

describe("Phase 2 Wallet & Append-Only Ledger Checks", () => {
  it("prevents negative balance and enforces idempotency keys", () => {
    const entries: LedgerEntryRecord[] = [];

    const overDebit = appendLedgerEntryIdempotent(entries, {
      walletProfileId: "u-1",
      type: "purchase_debit",
      amount: 500n,
      direction: "debit",
      idempotencyKey: "buy-1",
    });
    assert.equal(overDebit.ok, false);
    assert.equal(overDebit.balance, 0n);

    const credit1 = appendLedgerEntryIdempotent(entries, {
      walletProfileId: "u-1",
      type: "topup_credit",
      amount: 1000n,
      direction: "credit",
      idempotencyKey: "topup-1",
    });
    assert.equal(credit1.ok, true);
    assert.equal(credit1.balance, 1000n);

    const retryCredit1 = appendLedgerEntryIdempotent(entries, {
      walletProfileId: "u-1",
      type: "topup_credit",
      amount: 1000n,
      direction: "credit",
      idempotencyKey: "topup-1",
    });
    assert.equal(retryCredit1.ok, true);
    assert.equal(retryCredit1.duplicate, true);
    assert.equal(entries.length, 1);

    assert.equal(computeDerivedLedgerBalance(entries, "u-1"), 1000n);
  });

  it("calculates flat and percentage coupon discounts cleanly", () => {
    assert.equal(applyCouponDiscount(1000n, { active: true, type: "flat", value: 250n }), 750n);
    assert.equal(applyCouponDiscount(1000n, { active: true, type: "percent", value: 20n }), 800n);
    assert.equal(applyCouponDiscount(1000n, { active: true, type: "flat", value: 5000n }), 0n);
  });
});