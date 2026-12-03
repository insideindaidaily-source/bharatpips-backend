import {
  appendLedgerEntryIdempotent,
  type LedgerEntryRecord,
} from "./wallet-ledger.ts";

export interface LeaderboardCandidate {
  accountId: string;
  profileId: string;
  displayName: string;
  startingBalance: bigint;
  equity: bigint;
  maxDrawdownPctUsed: number;
  tradesCount: number;
  lastTradeCloseAtMs: number;
  state: "active" | "passed" | "breached" | "funded";
  disqualified?: boolean;
}

export interface RankedLeaderboardRow {
  rank: number;
  accountId: string;
  profileId: string;
  displayName: string;
  pnlPct: number;
  maxDrawdownPctUsed: number;
  tradesCount: number;
  state: LeaderboardCandidate["state"];
}

export interface PrizeTierRule {
  rankFrom: number;
  rankTo: number;
  fixedAmount?: bigint;
  poolPercent?: number;
  prizeDescription?: string;
}

export interface PrizeFulfillmentRecord {
  id: string;
  competitionId: string;
  entryId: string;
  winnerProfileId: string;
  whatsappNumber: string;
  prizeDetail: string;
  status: "pending" | "sent";
  sentAtMs: number | null;
  proofNote: string | null;
}

export function isLeaderboardFrozen(params: {
  competitionStatus: string;
  endAtMs: number;
  freezeMinutes: number;
  nowMs?: number;
}): boolean {
  const now = params.nowMs ?? Date.now();
  if (params.competitionStatus === "results_declared") return false;
  if (params.freezeMinutes <= 0) return false;
  const freezeStartMs = params.endAtMs - params.freezeMinutes * 60 * 1000;
  return now >= freezeStartMs && now < params.endAtMs;
}

export function computeCompetitionLeaderboard(
  candidates: readonly LeaderboardCandidate[]
): RankedLeaderboardRow[] {
  const eligible = candidates.filter((c) => !c.disqualified);

  const scored = eligible.map((c) => {
    const net = c.equity - c.startingBalance;
    const pnlPct =
      c.startingBalance > 0n
        ? Number((net * 1000000n) / c.startingBalance) / 10000
        : 0;
    return { ...c, pnlPct };
  });

  // Sort: non-breached above breached, then higher pnlPct, lower maxDD, higher tradesCount, earlier lastTradeCloseAtMs
  scored.sort((a, b) => {
    const aBreached = a.state === "breached" ? 1 : 0;
    const bBreached = b.state === "breached" ? 1 : 0;
    if (aBreached !== bBreached) return aBreached - bBreached;
    if (b.pnlPct !== a.pnlPct) return b.pnlPct - a.pnlPct;
    if (a.maxDrawdownPctUsed !== b.maxDrawdownPctUsed) {
      return a.maxDrawdownPctUsed - b.maxDrawdownPctUsed;
    }
    if (b.tradesCount !== a.tradesCount) return b.tradesCount - a.tradesCount;
    return a.lastTradeCloseAtMs - b.lastTradeCloseAtMs;
  });

  return scored.map((row, idx) => ({
    rank: idx + 1,
    accountId: row.accountId,
    profileId: row.profileId,
    displayName: row.displayName,
    pnlPct: row.pnlPct,
    maxDrawdownPctUsed: row.maxDrawdownPctUsed,
    tradesCount: row.tradesCount,
    state: row.state,
  }));
}

export function declareCompetitionResultsAndFulfillPrizes(params: {
  competitionId: string;
  prizeMode: "fixed" | "pool_percent";
  totalPoolBpc: bigint;
  prizeTiers: readonly PrizeTierRule[];
  rankedRows: readonly RankedLeaderboardRow[];
  entryMapByProfile: Record<string, { entryId: string; whatsappNumber: string }>;
  ledger: LedgerEntryRecord[];
  fulfillments: PrizeFulfillmentRecord[];
  nowMs?: number;
}): { creditedCount: number; fulfillmentCount: number } {
  const {
    competitionId,
    prizeMode,
    totalPoolBpc,
    prizeTiers,
    rankedRows,
    entryMapByProfile,
    ledger,
    fulfillments,
  } = params;
  const now = params.nowMs ?? Date.now();
  let creditedCount = 0;
  let fulfillmentCount = 0;

  for (const row of rankedRows) {
    if (row.state === "breached") continue;
    const tier = prizeTiers.find((t) => row.rank >= t.rankFrom && row.rank <= t.rankTo);
    if (!tier) continue;

    let bpcPrize = 0n;
    if (prizeMode === "fixed" && tier.fixedAmount && tier.fixedAmount > 0n) {
      bpcPrize = tier.fixedAmount;
    } else if (prizeMode === "pool_percent" && tier.poolPercent && tier.poolPercent > 0) {
      bpcPrize = (totalPoolBpc * BigInt(Math.round(tier.poolPercent * 100))) / 10000n;
    }

    if (bpcPrize > 0n) {
      const creditRes = appendLedgerEntryIdempotent(ledger, {
        walletProfileId: row.profileId,
        type: "prize_credit",
        amount: bpcPrize,
        direction: "credit",
        idempotencyKey: `prize_${competitionId}_rank_${row.rank}_${row.profileId}`,
        refType: "competition",
        refId: competitionId,
        note: `Rank #${row.rank} prize payout`,
        nowMs: now,
      });
      if (creditRes.ok && !creditRes.duplicate) {
        creditedCount += 1;
      }
    }

    if (tier.prizeDescription) {
      const info = entryMapByProfile[row.profileId];
      if (info && !fulfillments.some((f) => f.competitionId === competitionId && f.entryId === info.entryId)) {
        fulfillments.push({
          id: `ful_${fulfillments.length + 1}`,
          competitionId,
          entryId: info.entryId,
          winnerProfileId: row.profileId,
          whatsappNumber: info.whatsappNumber,
          prizeDetail: tier.prizeDescription,
          status: "pending",
          sentAtMs: null,
          proofNote: null,
        });
        fulfillmentCount += 1;
      }
    }
  }

  return { creditedCount, fulfillmentCount };
}