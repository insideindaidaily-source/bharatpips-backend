import type { Pool } from "pg";
import type { LedgerEntryType, LedgerDirection } from "./wallet-ledger.ts";

export interface PgLedgerInsertInput {
  walletProfileId: string;
  type: LedgerEntryType;
  amount: bigint;
  direction: LedgerDirection;
  idempotencyKey: string;
  refType?: string | null;
  refId?: string | null;
  createdBy?: string | null;
  note?: string | null;
}

export async function getPgDerivedBalance(
  pool: Pool,
  walletProfileId: string
): Promise<bigint> {
  const res = await pool.query(
    `SELECT COALESCE(
       SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END),
       0
     )::text AS bal
     FROM ledger_entries
     WHERE wallet_profile_id = $1`,
    [walletProfileId]
  );
  const raw = String(res.rows[0]?.bal ?? "0");
  return BigInt(raw);
}

export async function appendPgLedgerEntryIdempotent(
  pool: Pool,
  input: PgLedgerInsertInput
): Promise<{
  ok: boolean;
  duplicate?: boolean;
  error?: string;
  balance: bigint;
}> {
  const cleanKey = input.idempotencyKey.trim();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      input.walletProfileId,
    ]);

    const balRes = await client.query(
      `SELECT COALESCE(
         SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END),
         0
       )::text AS bal
       FROM ledger_entries
       WHERE wallet_profile_id = $1`,
      [input.walletProfileId]
    );
    const currentBalance = BigInt(String(balRes.rows[0]?.bal ?? "0"));

    if (!cleanKey) {
      await client.query("ROLLBACK");
      return { ok: false, error: "idempotencyKey is required", balance: currentBalance };
    }
    if (input.amount <= 0n) {
      await client.query("ROLLBACK");
      return { ok: false, error: "amount must be positive", balance: currentBalance };
    }

    const dupRes = await client.query(
      `SELECT id FROM ledger_entries WHERE idempotency_key = $1 LIMIT 1`,
      [cleanKey]
    );
    if (dupRes.rowCount && dupRes.rowCount > 0) {
      await client.query("COMMIT");
      return { ok: true, duplicate: true, balance: currentBalance };
    }

    const nextBalance =
      input.direction === "credit"
        ? currentBalance + input.amount
        : currentBalance - input.amount;

    if (nextBalance < 0n) {
      await client.query("ROLLBACK");
      return {
        ok: false,
        error: "Insufficient BPC balance; negative balance is not allowed",
        balance: currentBalance,
      };
    }

    await client.query(
      `INSERT INTO ledger_entries (
         wallet_profile_id,
         type,
         amount,
         direction,
         ref_type,
         ref_id,
         idempotency_key,
         balance_after,
         created_by,
         note
       ) VALUES ($1, $2, $3::bigint, $4, $5, $6, $7, $8::bigint, $9, $10)`,
      [
        input.walletProfileId,
        input.type,
        input.amount.toString(),
        input.direction,
        input.refType ?? null,
        input.refId ?? null,
        cleanKey,
        nextBalance.toString(),
        input.createdBy ?? null,
        input.note ?? null,
      ]
    );

    await client.query("COMMIT");
    return { ok: true, duplicate: false, balance: nextBalance };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      balance: 0n,
    };
  } finally {
    client.release();
  }
}