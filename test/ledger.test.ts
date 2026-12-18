import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { withTransaction } from '../src/db.ts';
import { getBalance, getTrialBalance, LedgerError, postTransaction } from '../src/ledger.ts';
import { createHarness, resetDatabase, type Harness } from './helpers.ts';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.close());
beforeEach(() => resetDatabase(h.db));

const capture = (dedupeKey: string) => ({
  kind: 'test',
  dedupeKey,
  entries: [
    { account: 'clearing:paystack', direction: 'debit' as const, amountMinor: 98_500n },
    { account: 'fees:provider', direction: 'debit' as const, amountMinor: 1_500n },
    { account: 'merchant:payable', direction: 'credit' as const, amountMinor: 100_000n },
  ],
});

describe('ledger', () => {
  it('posts a balanced transaction and derives balances from entries', async () => {
    const posted = await withTransaction(h.db, (tx) => postTransaction(tx, capture('a')));
    expect(posted.created).toBe(true);

    expect((await getBalance(h.db, 'clearing:paystack'))?.balanceMinor).toBe(98_500n);
    expect((await getBalance(h.db, 'fees:provider'))?.balanceMinor).toBe(1_500n);
    // A liability grows on the credit side.
    expect((await getBalance(h.db, 'merchant:payable'))?.balanceMinor).toBe(100_000n);
    expect(await getTrialBalance(h.db)).toEqual({
      debitsMinor: 100_000n,
      creditsMinor: 100_000n,
      balanced: true,
    });
  });

  it('posts a dedupe key only once', async () => {
    await withTransaction(h.db, (tx) => postTransaction(tx, capture('same')));
    const again = await withTransaction(h.db, (tx) => postTransaction(tx, capture('same')));
    expect(again.created).toBe(false);
    expect((await getBalance(h.db, 'merchant:payable'))?.balanceMinor).toBe(100_000n);
  });

  it('refuses an unbalanced transaction before touching the database', async () => {
    const unbalanced = {
      kind: 'test',
      dedupeKey: 'bad',
      entries: [
        { account: 'clearing:paystack', direction: 'debit' as const, amountMinor: 100n },
        { account: 'merchant:payable', direction: 'credit' as const, amountMinor: 99n },
      ],
    };
    await expect(
      withTransaction(h.db, (tx) => postTransaction(tx, unbalanced)),
    ).rejects.toBeInstanceOf(LedgerError);
    expect((await getTrialBalance(h.db)).debitsMinor).toBe(0n);
  });

  it('rolls the whole transaction back for an unknown account', async () => {
    const input = {
      kind: 'test',
      dedupeKey: 'unknown',
      entries: [
        { account: 'clearing:paystack', direction: 'debit' as const, amountMinor: 100n },
        { account: 'no:such:account', direction: 'credit' as const, amountMinor: 100n },
      ],
    };
    await expect(withTransaction(h.db, (tx) => postTransaction(tx, input))).rejects.toBeInstanceOf(
      LedgerError,
    );
    expect((await getTrialBalance(h.db)).debitsMinor).toBe(0n);
  });

  it('is protected by the database even when the application is bypassed', async () => {
    // Raw SQL, no application checks: a one-sided entry must not survive COMMIT.
    const oneSided = withTransaction(h.db, async (tx) => {
      const t = await tx.query<{ id: string }>(
        `INSERT INTO ledger_transactions (kind, dedupe_key) VALUES ('raw', 'raw-1') RETURNING id`,
      );
      await tx.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, direction, amount_minor)
         SELECT $1, id, 'debit', 500 FROM accounts WHERE code = 'clearing:paystack'`,
        [t.rows[0]?.id],
      );
    });
    await expect(oneSided).rejects.toThrow(/unbalanced/);
    expect((await getTrialBalance(h.db)).debitsMinor).toBe(0n);
  });

  it('never lets a posted entry be changed or deleted', async () => {
    await withTransaction(h.db, (tx) => postTransaction(tx, capture('immutable')));
    await expect(h.db.query('UPDATE ledger_entries SET amount_minor = 1')).rejects.toThrow(
      /immutable/,
    );
    await expect(h.db.query('DELETE FROM ledger_entries')).rejects.toThrow(/immutable/);
    await expect(h.db.query('DELETE FROM ledger_transactions')).rejects.toThrow(/immutable/);
    expect((await getBalance(h.db, 'merchant:payable'))?.balanceMinor).toBe(100_000n);
  });
});
