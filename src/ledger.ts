import type { Queryable, Tx } from './db.ts';

export type Direction = 'debit' | 'credit';

export interface EntryInput {
  /** Account code, e.g. "clearing:paystack". */
  account: string;
  direction: Direction;
  amountMinor: bigint;
}

export interface PostInput {
  kind: string;
  /** Identifies the business event. Posting the same key twice is a no-op. */
  dedupeKey: string;
  paymentId?: string;
  refundId?: string;
  entries: EntryInput[];
}

export class LedgerError extends Error {
  override name = 'LedgerError';
}

/**
 * Posts one balanced transaction to the ledger. Must run inside the same
 * database transaction as the state change it records, so the two cannot
 * drift apart.
 *
 * Returns `created: false` when the dedupe key was already posted.
 * The balance rule is checked here for a clear error, and again by a
 * deferred constraint trigger in the database, which is the real guarantee.
 */
export async function postTransaction(
  tx: Tx,
  input: PostInput,
): Promise<{ id: string | null; created: boolean }> {
  assertBalanced(input.entries);

  const inserted = await tx.query<{ id: string }>(
    `INSERT INTO ledger_transactions (kind, dedupe_key, payment_id, refund_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING id`,
    [input.kind, input.dedupeKey, input.paymentId ?? null, input.refundId ?? null],
  );
  const row = inserted.rows[0];
  if (!row) return { id: null, created: false };

  for (const entry of input.entries) {
    const result = await tx.query(
      `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_minor)
       SELECT $1, id, $3, $4 FROM accounts WHERE code = $2`,
      [row.id, entry.account, entry.direction, entry.amountMinor],
    );
    if (result.rowCount !== 1) {
      throw new LedgerError(`unknown ledger account: ${entry.account}`);
    }
  }
  return { id: row.id, created: true };
}

function assertBalanced(entries: EntryInput[]): void {
  if (entries.length < 2) {
    throw new LedgerError('a ledger transaction needs at least two entries');
  }
  let debits = 0n;
  let credits = 0n;
  for (const entry of entries) {
    if (entry.amountMinor <= 0n) {
      throw new LedgerError('ledger entry amounts must be positive');
    }
    if (entry.direction === 'debit') debits += entry.amountMinor;
    else credits += entry.amountMinor;
  }
  if (debits !== credits) {
    throw new LedgerError(`unbalanced transaction: debits ${debits}, credits ${credits}`);
  }
}

export interface AccountBalance {
  code: string;
  type: 'asset' | 'liability' | 'revenue' | 'expense';
  currency: string;
  debitsMinor: bigint;
  creditsMinor: bigint;
  /** Signed in the account's normal direction: positive is the usual state. */
  balanceMinor: bigint;
}

/** The balance of one account, derived from its entries. Nothing is stored. */
export async function getBalance(db: Queryable, code: string): Promise<AccountBalance | null> {
  const result = await db.query<{
    code: string;
    type: AccountBalance['type'];
    currency: string;
    debits: bigint | null;
    credits: bigint | null;
  }>(
    `SELECT a.code, a.type, a.currency,
            sum(e.amount_minor) FILTER (WHERE e.direction = 'debit')::bigint  AS debits,
            sum(e.amount_minor) FILTER (WHERE e.direction = 'credit')::bigint AS credits
     FROM accounts a
     LEFT JOIN ledger_entries e ON e.account_id = a.id
     WHERE a.code = $1
     GROUP BY a.id`,
    [code],
  );
  const row = result.rows[0];
  if (!row) return null;

  const debitsMinor = row.debits ?? 0n;
  const creditsMinor = row.credits ?? 0n;
  const debitNormal = row.type === 'asset' || row.type === 'expense';
  return {
    code: row.code,
    type: row.type,
    currency: row.currency.trim(),
    debitsMinor,
    creditsMinor,
    balanceMinor: debitNormal ? debitsMinor - creditsMinor : creditsMinor - debitsMinor,
  };
}

/** Total debits and credits across the whole ledger. They must always match. */
export async function getTrialBalance(
  db: Queryable,
): Promise<{ debitsMinor: bigint; creditsMinor: bigint; balanced: boolean }> {
  const result = await db.query<{ debits: bigint | null; credits: bigint | null }>(
    `SELECT sum(amount_minor) FILTER (WHERE direction = 'debit')::bigint  AS debits,
            sum(amount_minor) FILTER (WHERE direction = 'credit')::bigint AS credits
     FROM ledger_entries`,
  );
  const debitsMinor = result.rows[0]?.debits ?? 0n;
  const creditsMinor = result.rows[0]?.credits ?? 0n;
  return { debitsMinor, creditsMinor, balanced: debitsMinor === creditsMinor };
}
