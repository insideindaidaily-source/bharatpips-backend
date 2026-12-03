import {
  appendLedgerEntryIdempotent,
  computeDerivedLedgerBalance,
  type LedgerEntryRecord,
} from "./wallet-ledger.ts";

export type TopupStatus = "pending" | "approved" | "rejected" | "expired";

export interface CouponRecord {
  id: string;
  code: string;
  active: boolean;
  type: "percent" | "flat";
  value: bigint;
  usageLimit: number | null;
  usedCount: number;
  expiresAtMs: number | null;
}

export interface TopupRequestRecord {
  id: string;
  profileId: string;
  claimedAmount: bigint;
  approvedAmount: bigint | null;
  utr: string;
  couponId: string | null;
  status: TopupStatus;
  duplicateFlag: boolean;
  rejectReason: string | null;
  expiresAtMs: number;
  createdAtMs: number;
}

export interface AdminAuditRecord {
  id: string;
  adminId: string;
  action: "admin_cash_in" | "admin_cash_out" | "topup_approve" | "topup_reject";
  targetProfileId: string;
  reason: string;
  meta: Record<string, string>;
  createdAtMs: number;
}

export function submitTopupRequest(
  requests: TopupRequestRecord[],
  utrRegistry: Set<string>,
  input: {
    id: string;
    profileId: string;
    claimedAmount: bigint;
    utr: string;
    couponId?: string | null;
    ttlMs?: number;
    nowMs?: number;
  }
): { ok: boolean; error?: string; request?: TopupRequestRecord } {
  const cleanUtr = input.utr.trim().toUpperCase();
  if (!cleanUtr) return { ok: false, error: "UTR is required" };
  if (input.claimedAmount <= 0n) return { ok: false, error: "claimedAmount must be positive" };

  const now = input.nowMs ?? Date.now();
  const isDuplicate = utrRegistry.has(cleanUtr);
  if (!isDuplicate) {
    utrRegistry.add(cleanUtr);
  }

  const reqRec: TopupRequestRecord = {
    id: input.id,
    profileId: input.profileId,
    claimedAmount: input.claimedAmount,
    approvedAmount: null,
    utr: cleanUtr,
    couponId: input.couponId ?? null,
    status: "pending",
    duplicateFlag: isDuplicate,
    rejectReason: null,
    expiresAtMs: now + (input.ttlMs ?? 24 * 60 * 60 * 1000),
    createdAtMs: now,
  };
  requests.push(reqRec);
  return { ok: true, request: reqRec };
}

export function expireStaleTopups(
  requests: TopupRequestRecord[],
  coupons: CouponRecord[],
  nowMs: number = Date.now()
): number {
  let expiredCount = 0;
  for (const r of requests) {
    if (r.status === "pending" && nowMs > r.expiresAtMs) {
      r.status = "expired";
      if (r.couponId) {
        const c = coupons.find((x) => x.id === r.couponId);
        if (c && c.usedCount > 0) c.usedCount -= 1;
      }
      expiredCount += 1;
    }
  }
  return expiredCount;
}

export function approveTopupRequest(params: {
  request: TopupRequestRecord;
  approvedAmount: bigint;
  idempotencyKey: string;
  reviewedByAdminId: string;
  ledger: LedgerEntryRecord[];
  audits: AdminAuditRecord[];
  coupon?: CouponRecord;
  nowMs?: number;
}): { ok: boolean; error?: string; balance: bigint } {
  const { request, approvedAmount, idempotencyKey, reviewedByAdminId, ledger, audits, coupon } = params;
  const now = params.nowMs ?? Date.now();
  const currentBal = computeDerivedLedgerBalance(ledger, request.profileId);

  if (request.status === "approved") {
    return { ok: true, balance: currentBal };
  }
  if (request.status !== "pending") {
    return { ok: false, error: `Cannot approve request in ${request.status} state`, balance: currentBal };
  }
  if (approvedAmount <= 0n) {
    return { ok: false, error: "approvedAmount must be positive", balance: currentBal };
  }

  const ledRes = appendLedgerEntryIdempotent(ledger, {
    walletProfileId: request.profileId,
    type: "topup_credit",
    amount: approvedAmount,
    direction: "credit",
    idempotencyKey,
    refType: "topup_request",
    refId: request.id,
    createdBy: reviewedByAdminId,
    note: `UTR ${request.utr} approved`,
    nowMs: now,
  });
  if (!ledRes.ok) {
    return { ok: false, error: ledRes.error, balance: currentBal };
  }

  request.status = "approved";
  request.approvedAmount = approvedAmount;

  if (coupon && coupon.id === request.couponId) {
    coupon.usedCount += 1;
  }

  audits.push({
    id: `aud_${audits.length + 1}`,
    adminId: reviewedByAdminId,
    action: "topup_approve",
    targetProfileId: request.profileId,
    reason: `Approved topup ${request.id} (UTR ${request.utr})`,
    meta: { amount: approvedAmount.toString(), utr: request.utr },
    createdAtMs: now,
  });

  return { ok: true, balance: ledRes.balance };
}

export function rejectTopupRequest(params: {
  request: TopupRequestRecord;
  reason: string;
  reviewedByAdminId: string;
  ledger: LedgerEntryRecord[];
  audits: AdminAuditRecord[];
  coupon?: CouponRecord;
  nowMs?: number;
}): { ok: boolean; error?: string; balance: bigint } {
  const { request, reason, reviewedByAdminId, ledger, audits, coupon } = params;
  const now = params.nowMs ?? Date.now();
  const bal = computeDerivedLedgerBalance(ledger, request.profileId);

  if (request.status !== "pending") {
    return { ok: false, error: `Cannot reject request in ${request.status} state`, balance: bal };
  }

  request.status = "rejected";
  request.rejectReason = reason.trim() || "Rejected by admin";

  if (coupon && coupon.id === request.couponId && coupon.usedCount > 0) {
    coupon.usedCount -= 1;
  }

  audits.push({
    id: `aud_${audits.length + 1}`,
    adminId: reviewedByAdminId,
    action: "topup_reject",
    targetProfileId: request.profileId,
    reason: request.rejectReason,
    meta: { utr: request.utr },
    createdAtMs: now,
  });

  return { ok: true, balance: bal };
}

export function adminCashMove(params: {
  action: "admin_cash_in" | "admin_cash_out";
  targetProfileId: string;
  amount: bigint;
  reason: string;
  idempotencyKey: string;
  adminId: string;
  ledger: LedgerEntryRecord[];
  audits: AdminAuditRecord[];
  nowMs?: number;
}): { ok: boolean; error?: string; balance: bigint } {
  const cleanReason = params.reason.trim();
  const bal = computeDerivedLedgerBalance(params.ledger, params.targetProfileId);
  if (!cleanReason) {
    return { ok: false, error: "Reason is mandatory for admin cash-in/cash-out", balance: bal };
  }

  const direction = params.action === "admin_cash_in" ? "credit" : "debit";
  const ledRes = appendLedgerEntryIdempotent(params.ledger, {
    walletProfileId: params.targetProfileId,
    type: params.action,
    amount: params.amount,
    direction,
    idempotencyKey: params.idempotencyKey,
    createdBy: params.adminId,
    note: cleanReason,
    nowMs: params.nowMs,
  });

  if (!ledRes.ok) {
    return { ok: false, error: ledRes.error, balance: bal };
  }

  if (!ledRes.duplicate) {
    params.audits.push({
      id: `aud_${params.audits.length + 1}`,
      adminId: params.adminId,
      action: params.action,
      targetProfileId: params.targetProfileId,
      reason: cleanReason,
      meta: { amount: params.amount.toString() },
      createdAtMs: params.nowMs ?? Date.now(),
    });
  }

  return { ok: true, balance: ledRes.balance };
}