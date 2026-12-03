import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { LedgerEntryRecord } from "../src/wallet-ledger.ts";
import {
  submitTopupRequest,
  approveTopupRequest,
  rejectTopupRequest,
  expireStaleTopups,
  adminCashMove,
  type TopupRequestRecord,
  type CouponRecord,
  type AdminAuditRecord,
} from "../src/topup-cashflow.ts";

describe("Phase 2 UTR Topups, Coupons & Admin Cashflow", () => {
  it("flags duplicate UTRs, supports edited approval amount, and stays idempotent", () => {
    const requests: TopupRequestRecord[] = [];
    const utrRegistry = new Set<string>();
    const ledger: LedgerEntryRecord[] = [];
    const audits: AdminAuditRecord[] = [];

    const r1 = submitTopupRequest(requests, utrRegistry, {
      id: "top-1",
      profileId: "u-1",
      claimedAmount: 500n,
      utr: "UTR123456",
      nowMs: 1000,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.request?.duplicateFlag, false);

    const r2 = submitTopupRequest(requests, utrRegistry, {
      id: "top-2",
      profileId: "u-2",
      claimedAmount: 500n,
      utr: "utr123456",
      nowMs: 2000,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.request?.duplicateFlag, true);

    const app1 = approveTopupRequest({
      request: r1.request!,
      approvedAmount: 450n,
      idempotencyKey: "idem-top-1",
      reviewedByAdminId: "admin-1",
      ledger,
      audits,
      nowMs: 3000,
    });
    assert.equal(app1.ok, true);
    assert.equal(app1.balance, 450n);

    const appRetry = approveTopupRequest({
      request: r1.request!,
      approvedAmount: 450n,
      idempotencyKey: "idem-top-1",
      reviewedByAdminId: "admin-1",
      ledger,
      audits,
      nowMs: 3100,
    });
    assert.equal(appRetry.ok, true);
    assert.equal(ledger.length, 1);
  });

  it("releases coupon count on reject/expiry and enforces cash-out balance + reason", () => {
    const requests: TopupRequestRecord[] = [];
    const utrRegistry = new Set<string>();
    const ledger: LedgerEntryRecord[] = [];
    const audits: AdminAuditRecord[] = [];
    const coupon: CouponRecord = {
      id: "cpn-1",
      code: "SAVE10",
      active: true,
      type: "flat",
      value: 100n,
      usageLimit: 5,
      usedCount: 1,
      expiresAtMs: null,
    };

    const rejReq = submitTopupRequest(requests, utrRegistry, {
      id: "top-3",
      profileId: "u-1",
      claimedAmount: 900n,
      utr: "UTR999",
      couponId: coupon.id,
      nowMs: 1000,
    }).request!;

    rejectTopupRequest({
      request: rejReq,
      reason: "UTR mismatch",
      reviewedByAdminId: "admin-1",
      ledger,
      audits,
      coupon,
      nowMs: 1500,
    });
    assert.equal(coupon.usedCount, 0);

    const staleReq = submitTopupRequest(requests, utrRegistry, {
      id: "top-4",
      profileId: "u-1",
      claimedAmount: 900n,
      utr: "UTR888",
      couponId: null,
      ttlMs: 500,
      nowMs: 1000,
    }).request!;
    coupon.usedCount = 1;
    staleReq.couponId = coupon.id;
    const expiredCount = expireStaleTopups(requests, [coupon], 2000);
    assert.equal(expiredCount, 1);
    assert.equal(staleReq.status, "expired");
    assert.equal(coupon.usedCount, 0);

    const cashIn = adminCashMove({
      action: "admin_cash_in",
      targetProfileId: "u-1",
      amount: 300n,
      reason: "Manual settlement",
      idempotencyKey: "ci-1",
      adminId: "super-1",
      ledger,
      audits,
    });
    assert.equal(cashIn.ok, true);
    assert.equal(cashIn.balance, 300n);

    const overCashOut = adminCashMove({
      action: "admin_cash_out",
      targetProfileId: "u-1",
      amount: 999n,
      reason: "Payout adjustment",
      idempotencyKey: "co-1",
      adminId: "super-1",
      ledger,
      audits,
    });
    assert.equal(overCashOut.ok, false);
    assert.equal(overCashOut.balance, 300n);
  });
});