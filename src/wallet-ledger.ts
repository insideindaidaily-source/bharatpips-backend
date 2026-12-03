export type LedgerEntryType =
  | "topup_credit"
  | "purchase_debit"
  | "refund_credit"
  | "prize_credit"
  | "admin_cash_in"
  | "admin_cash_out"
  | "admin_adjustment"
  | "reversal";

export type LedgerDirection = "credit" | "debit";

export interface LedgerEntryRecord {
  id: string;
  walletProfileId: string;
  type: LedgerEntryType;
  amount: bigint;
  direction: LedgerDirection;
  refType: string | null;
  refId: string | null;
  idempotencyKey: string;
  balanceAfter: bigint;
  createdBy: string | null;
  note: string | null;
  createdAtMs: number;
}

export interface AppendLedgerInput {
  walletProfileId: string;
  type: LedgerEntryType;
  amount: bigint;
  direction: LedgerDirection;
  idempotencyKey: string;
  refType?: string | null;
  refId?: string | null;
  createdBy?: string | null;
  note?: string | null;
  nowMs?: number;
}

export function computeDerivedLedgerBalance(
  entries: readonly Pick<LedgerEntryRecord, "walletProfileId" | "amount" | "direction">[],
  walletProfileId: string
): bigint {
  let balance = 0n;
  for (const e of entries) {
    if (e.walletProfileId !== walletProfileId) continue;
    if (e.direction === "credit") {
      balance += e.amount;
    } else {
      balance -= e.amount;
    }
  }
  return balance;
}

export function appendLedgerEntryIdempotent(
  entries: LedgerEntryRecord[],
  input: AppendLedgerInput
): { ok: boolean; duplicate?: boolean; error?: string; entry?: LedgerEntryRecord; balance: bigint } {
  const cleanKey = input.idempotencyKey.trim();
  const currentBalance = computeDerivedLedgerBalance(entries, input.walletProfileId);

  if (!cleanKey) {
    return { ok: false, error: "idempotencyKey is required", balance: currentBalance };
  }
  if (input.amount <= 0n) {
    return { ok: false, error: "amount must be a positive bigint", balance: currentBalance };
  }

  const existing = entries.find((e) => e.idempotencyKey === cleanKey);
  if (existing) {
    return { ok: true, duplicate: true, entry: existing, balance: currentBalance };
  }

  const nextBalance =
    input.direction === "credit"
      ? currentBalance + input.amount
      : currentBalance - input.amount;

  if (nextBalance < 0n) {
    return { ok: false, error: "Insufficient BPC balance; negative balance is not allowed", balance: currentBalance };
  }

  const created: LedgerEntryRecord = {
    id: `led_${entries.length + 1}`,
    walletProfileId: input.walletProfileId,
    type: input.type,
    amount: input.amount,
    direction: input.direction,
    refType: input.refType ?? null,
    refId: input.refId ?? null,
    idempotencyKey: cleanKey,
    balanceAfter: nextBalance,
    createdBy: input.createdBy ?? null,
    note: input.note ?? null,
    createdAtMs: input.nowMs ?? Date.now(),
  };

  entries.push(created);
  return { ok: true, duplicate: false, entry: created, balance: nextBalance };
}

export function applyCouponDiscount(
  baseAmount: bigint,
  coupon: {
    active: boolean;
    type: "percent" | "flat";
    value: bigint;
    expiresAtMs?: number | null;
    nowMs?: number;
  }
): bigint {
  if (baseAmount <= 0n || !coupon.active) return baseAmount;
  const now = coupon.nowMs ?? Date.now();
  if (typeof coupon.expiresAtMs === "number" && now > coupon.expiresAtMs) {
    return baseAmount;
  }
  let discounted = baseAmount;
  if (coupon.type === "flat") {
    discounted = baseAmount - coupon.value;
  } else {
    const pctCut = (baseAmount * coupon.value) / 100n;
    discounted = baseAmount - pctCut;
  }
  return discounted > 0n ? discounted : 0n;
}