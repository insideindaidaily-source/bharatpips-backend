import {
  appendLedgerEntryIdempotent,
  computeDerivedLedgerBalance,
  type LedgerEntryRecord,
} from "./wallet-ledger.ts";

export type CompetitionStatus =
  | "draft"
  | "upcoming"
  | "live"
  | "ended"
  | "results_declared"
  | "cancelled";

export type EntryStatus =
  | "waitlisted"
  | "active"
  | "passed"
  | "breached"
  | "funded"
  | "disqualified";

export interface CompetitionConfig {
  id: string;
  name: string;
  entryType: "free" | "paid";
  entryPrice: bigint;
  startingBalance: bigint;
  status: CompetitionStatus;
  isPublished: boolean;
  startAtMs: number;
  endAtMs: number;
  registrationDeadlineMs: number;
  maxParticipants: number | null;
  waitlistEnabled: boolean;
  minParticipants: number;
  maxEntriesPerUser: number;
  freezeMinutes: number;
  refundedAtMs?: number | null;
}

export interface CompetitionEntryRecord {
  id: string;
  competitionId: string;
  profileId: string;
  accountId: string | null;
  purchaseLedgerId: string | null;
  status: EntryStatus;
  joinedAtMs: number;
}

export interface ScopedTradingAccount {
  id: string;
  entryId: string;
  profileId: string;
  competitionId: string;
  balance: bigint;
  equity: bigint;
  highWaterMark: bigint;
  dailyStartEquity: bigint;
  state: "active" | "passed" | "breached" | "funded";
}

export function canTransitionCompetitionStatus(
  from: CompetitionStatus,
  to: CompetitionStatus
): boolean {
  if (from === to) return true;
  if (to === "cancelled" && (from === "draft" || from === "upcoming" || from === "live")) {
    return true;
  }
  const allowedNext: Record<CompetitionStatus, readonly CompetitionStatus[]> = {
    draft: ["upcoming", "cancelled"],
    upcoming: ["live", "cancelled"],
    live: ["ended", "cancelled"],
    ended: ["results_declared"],
    results_declared: [],
    cancelled: [],
  };
  return allowedNext[from].includes(to);
}

export function purchaseCompetitionEntry(params: {
  competition: CompetitionConfig;
  profileId: string;
  idempotencyKey: string;
  entries: CompetitionEntryRecord[];
  accounts: ScopedTradingAccount[];
  ledger: LedgerEntryRecord[];
  nowMs?: number;
}): {
  ok: boolean;
  error?: string;
  entry?: CompetitionEntryRecord;
  account?: ScopedTradingAccount;
  balance: bigint;
} {
  const { competition, profileId, idempotencyKey, entries, accounts, ledger } = params;
  const now = params.nowMs ?? Date.now();
  const currentBal = computeDerivedLedgerBalance(ledger, profileId);

  if (!competition.isPublished || competition.status !== "upcoming") {
    return { ok: false, error: "Competition is not open for joining", balance: currentBal };
  }
  if (now > competition.registrationDeadlineMs) {
    return { ok: false, error: "Registration deadline has passed", balance: currentBal };
  }

  const existingUserEntries = entries.filter(
    (e) =>
      e.competitionId === competition.id &&
      e.profileId === profileId &&
      e.status !== "disqualified"
  );
  if (existingUserEntries.length >= competition.maxEntriesPerUser) {
    return {
      ok: false,
      error: `Maximum entries per user (${competition.maxEntriesPerUser}) reached`,
      balance: currentBal,
    };
  }

  let purchaseLedgerId: string | null = null;
  let updatedBalance = currentBal;

  if (competition.entryType === "paid" && competition.entryPrice > 0n) {
    const debitRes = appendLedgerEntryIdempotent(ledger, {
      walletProfileId: profileId,
      type: "purchase_debit",
      amount: competition.entryPrice,
      direction: "debit",
      idempotencyKey,
      refType: "competition_entry",
      refId: null,
      note: `Entry fee for ${competition.name}`,
      nowMs: now,
    });
    if (!debitRes.ok || !debitRes.entry) {
      return { ok: false, error: debitRes.error || "Payment failed", balance: currentBal };
    }
    purchaseLedgerId = debitRes.entry.id;
    updatedBalance = debitRes.balance;
  }

  const occupiedCount = entries.filter(
    (e) => e.competitionId === competition.id && e.status !== "waitlisted" && e.status !== "disqualified"
  ).length;

  const isFull =
    typeof competition.maxParticipants === "number" && occupiedCount >= competition.maxParticipants;

  if (isFull && !competition.waitlistEnabled) {
    return { ok: false, error: "Competition slots are full", balance: currentBal };
  }

  const entryId = `ent_${entries.length + 1}`;
  let createdAccount: ScopedTradingAccount | undefined;

  if (isFull && competition.waitlistEnabled) {
    const waitEntry: CompetitionEntryRecord = {
      id: entryId,
      competitionId: competition.id,
      profileId,
      accountId: null,
      purchaseLedgerId,
      status: "waitlisted",
      joinedAtMs: now,
    };
    entries.push(waitEntry);
    return { ok: true, entry: waitEntry, balance: updatedBalance };
  }

  const accId = `acc_${accounts.length + 1}`;
  createdAccount = {
    id: accId,
    entryId,
    profileId,
    competitionId: competition.id,
    balance: competition.startingBalance,
    equity: competition.startingBalance,
    highWaterMark: competition.startingBalance,
    dailyStartEquity: competition.startingBalance,
    state: "active",
  };
  accounts.push(createdAccount);

  const activeEntry: CompetitionEntryRecord = {
    id: entryId,
    competitionId: competition.id,
    profileId,
    accountId: accId,
    purchaseLedgerId,
    status: "active",
    joinedAtMs: now,
  };
  entries.push(activeEntry);

  return { ok: true, entry: activeEntry, account: createdAccount, balance: updatedBalance };
}

export function promoteNextWaitlistedEntry(params: {
  competition: CompetitionConfig;
  entries: CompetitionEntryRecord[];
  accounts: ScopedTradingAccount[];
  nowMs?: number;
}): CompetitionEntryRecord | null {
  const { competition, entries, accounts } = params;
  const occupiedCount = entries.filter(
    (e) => e.competitionId === competition.id && e.status !== "waitlisted" && e.status !== "disqualified"
  ).length;

  if (typeof competition.maxParticipants === "number" && occupiedCount >= competition.maxParticipants) {
    return null;
  }

  const nextWait = entries.find(
    (e) => e.competitionId === competition.id && e.status === "waitlisted"
  );
  if (!nextWait) return null;

  const accId = `acc_${accounts.length + 1}`;
  accounts.push({
    id: accId,
    entryId: nextWait.id,
    profileId: nextWait.profileId,
    competitionId: competition.id,
    balance: competition.startingBalance,
    equity: competition.startingBalance,
    highWaterMark: competition.startingBalance,
    dailyStartEquity: competition.startingBalance,
    state: "active",
  });

  nextWait.accountId = accId;
  nextWait.status = "active";
  return nextWait;
}

export function cancelUnderfilledCompetitionAndRefund(params: {
  competition: CompetitionConfig;
  entries: CompetitionEntryRecord[];
  ledger: LedgerEntryRecord[];
  nowMs?: number;
}): { cancelled: boolean; refundedCount: number } {
  const { competition, entries, ledger } = params;
  const now = params.nowMs ?? Date.now();

  if (
    competition.refundedAtMs ||
    competition.status === "results_declared" ||
    competition.status === "ended"
  ) {
    return { cancelled: false, refundedCount: 0 };
  }

  const validCount = entries.filter(
    (e) => e.competitionId === competition.id && e.status !== "disqualified"
  ).length;

  if (now < competition.startAtMs || validCount >= competition.minParticipants) {
    return { cancelled: false, refundedCount: 0 };
  }

  competition.status = "cancelled";
  competition.refundedAtMs = now;
  let refundedCount = 0;

  if (competition.entryType === "paid" && competition.entryPrice > 0n) {
    for (const e of entries) {
      if (e.competitionId === competition.id && e.purchaseLedgerId) {
        const res = appendLedgerEntryIdempotent(ledger, {
          walletProfileId: e.profileId,
          type: "refund_credit",
          amount: competition.entryPrice,
          direction: "credit",
          idempotencyKey: `refund_${competition.id}_${e.id}`,
          refType: "competition_entry",
          refId: e.id,
          note: `Auto-refund for cancelled competition ${competition.name}`,
          nowMs: now,
        });
        if (res.ok && !res.duplicate) {
          refundedCount += 1;
        }
      }
    }
  }

  return { cancelled: true, refundedCount };
}