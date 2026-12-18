import { withTransaction, type Db, type Queryable } from './db.ts';
import { postTransaction } from './ledger.ts';
import { minorToJson } from './money.ts';
import type { Deps, PaymentRow } from './payments.ts';
import { flutterwaveCanRefund } from './providers/flutterwave.ts';
import {
  isDefiniteRejection,
  type PaymentProvider,
  type ProviderName,
  type ProviderRefund,
} from './providers/types.ts';

/**
 * Refunds send money out, so the rules are stricter than for taking it in.
 *
 *   1. The amount is reserved before the provider is called. The payment row
 *      is locked while the reservation is made, so two refunds racing for the
 *      last naira cannot both get it.
 *   2. A refund is only `failed` when the provider clearly said no. If the
 *      call timed out or the connection dropped, the provider may have acted:
 *      the refund becomes `unknown` and keeps its amount reserved. Retrying
 *      blind is how a customer gets refunded twice.
 *   3. The ledger is posted when the provider reports the refund processed,
 *      not when it is requested, and once per refund.
 */
export interface RefundRow {
  id: string;
  payment_id: string;
  amount_minor: bigint;
  status: 'pending' | 'succeeded' | 'failed' | 'unknown';
  provider_refund_id: string | null;
  failure_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export function refundToJson(row: RefundRow) {
  return {
    id: row.id,
    paymentId: row.payment_id,
    amount: minorToJson(row.amount_minor),
    status: row.status,
    failureReason: row.failure_reason,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export type RefundErrorCode =
  | 'payment_not_found'
  | 'payment_not_refundable'
  | 'amount_exceeds_refundable'
  | 'amount_not_supported_by_provider'
  | 'provider_not_configured';

/** The request cannot be attempted. Nothing was reserved and no provider was called. */
export class RefundError extends Error {
  override name = 'RefundError';
  constructor(readonly code: RefundErrorCode) {
    super(code);
  }
}

export async function findRefund(db: Queryable, id: string): Promise<RefundRow | null> {
  const result = await db.query<RefundRow>('SELECT * FROM refunds WHERE id = $1', [id]);
  return result.rows[0] ?? null;
}

/**
 * Refunds part or all of a payment. `amountMinor` null means everything that
 * is still refundable.
 */
export async function createRefund(
  deps: Deps,
  paymentId: string,
  amountMinor: bigint | null,
): Promise<RefundRow> {
  const reserved = await withTransaction(deps.db, async (tx) => {
    const locked = await tx.query<PaymentRow>('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [
      paymentId,
    ]);
    const payment = locked.rows[0];
    if (!payment) throw new RefundError('payment_not_found');
    if (payment.status !== 'succeeded') throw new RefundError('payment_not_refundable');
    if (!deps.providers[payment.provider]) throw new RefundError('provider_not_configured');

    // Everything not known to have failed counts against the payment,
    // including refunds whose outcome is unknown.
    const taken = await tx.query<{ total: bigint }>(
      `SELECT coalesce(sum(amount_minor), 0)::bigint AS total FROM refunds
       WHERE payment_id = $1 AND status <> 'failed'`,
      [paymentId],
    );
    const alreadyReserved = taken.rows[0]?.total ?? 0n;
    const refundable = payment.amount_minor - alreadyReserved;
    const amount = amountMinor ?? refundable;
    if (amount <= 0n || amount > refundable) throw new RefundError('amount_exceeds_refundable');

    const full = alreadyReserved === 0n && amount === payment.amount_minor;
    if (payment.provider === 'flutterwave' && !flutterwaveCanRefund(amount, full)) {
      throw new RefundError('amount_not_supported_by_provider');
    }

    const inserted = await tx.query<RefundRow>(
      'INSERT INTO refunds (payment_id, amount_minor) VALUES ($1, $2) RETURNING *',
      [paymentId, amount],
    );
    const refund = inserted.rows[0];
    if (!refund) throw new Error('refund insert returned no row');
    return { refund, payment, full };
  });

  const { refund, payment, full } = reserved;
  const provider = deps.providers[payment.provider] as PaymentProvider;

  let answer: ProviderRefund;
  try {
    // Outside any database transaction: no lock is held across the network call.
    answer = await provider.refund({
      reference: payment.reference,
      providerTransactionId: payment.provider_transaction_id,
      amountMinor: refund.amount_minor,
      full,
    });
  } catch (error) {
    const rejected = isDefiniteRejection(error);
    const updated = await deps.db.query<RefundRow>(
      `UPDATE refunds SET status = $2, failure_reason = $3, updated_at = now()
       WHERE id = $1 AND status = 'pending' RETURNING *`,
      [
        refund.id,
        rejected ? 'failed' : 'unknown',
        rejected ? 'rejected_by_provider' : 'provider_outcome_unknown',
      ],
    );
    return updated.rows[0] ?? refund;
  }

  await deps.db.query(
    `UPDATE refunds SET provider_refund_id = $2, updated_at = now() WHERE id = $1`,
    [refund.id, answer.providerRefundId],
  );
  await applyProviderRefund(deps.db, refund.id, payment.provider, answer);
  return (await findRefund(deps.db, refund.id)) ?? refund;
}

export type RefundOutcome = 'succeeded' | 'failed' | 'pending' | 'unknown' | 'already_final';

/**
 * Applies what the provider says about a refund. Safe to call any number of
 * times, from the create call, a webhook and the sweep at once: the refund row
 * is locked, it leaves `pending` once, and the ledger entry has a unique key.
 */
export function applyProviderRefund(
  db: Db,
  refundId: string,
  providerName: ProviderName,
  answer: ProviderRefund,
): Promise<RefundOutcome> {
  return withTransaction(db, async (tx) => {
    const locked = await tx.query<RefundRow>('SELECT * FROM refunds WHERE id = $1 FOR UPDATE', [
      refundId,
    ]);
    const refund = locked.rows[0];
    if (!refund || refund.status !== 'pending') return 'already_final';
    if (answer.status === 'pending') return 'pending';

    const close = async (status: RefundRow['status'], reason: string | null) => {
      await tx.query(
        `UPDATE refunds SET status = $2, failure_reason = $3, updated_at = now() WHERE id = $1`,
        [refundId, status, reason],
      );
    };

    if (answer.status === 'failed') {
      await close('failed', 'failed_at_provider');
      return 'failed';
    }

    // The provider refunded a different amount than was asked for. The books
    // must not be posted on a guess; keep it reserved for a person to resolve.
    if (answer.amountMinor !== null && answer.amountMinor !== refund.amount_minor) {
      await close('unknown', 'refunded_amount_mismatch');
      return 'unknown';
    }

    await close('succeeded', null);
    // The merchant is owed less, and the provider holds less of our money.
    await postTransaction(tx, {
      kind: 'refund_processed',
      dedupeKey: `refund:${refundId}:processed`,
      paymentId: refund.payment_id,
      refundId,
      entries: [
        { account: 'merchant:payable', direction: 'debit', amountMinor: refund.amount_minor },
        {
          account: `clearing:${providerName}`,
          direction: 'credit',
          amountMinor: refund.amount_minor,
        },
      ],
    });
    return 'succeeded';
  });
}

interface OpenRefund {
  id: string;
  provider: ProviderName;
  provider_refund_id: string;
}

/** Asks the provider about one open refund and applies the answer. */
export async function refreshRefund(deps: Deps, open: OpenRefund): Promise<RefundOutcome> {
  const provider = deps.providers[open.provider];
  if (!provider) throw new Error(`provider ${open.provider} is not configured`);
  const answer = await provider.getRefund(open.provider_refund_id);
  if (!answer) return 'pending';
  return applyProviderRefund(deps.db, open.id, open.provider, answer);
}

/**
 * A refund webhook is only a nudge. Whatever it claims, the open refunds it
 * points at are fetched again from the provider and that answer is applied.
 */
export async function refreshRefundsForEvent(
  deps: Deps,
  providerName: ProviderName,
  event: {
    reference: string | null;
    providerRefundId?: string | null;
    providerTransactionId?: string | null;
  },
): Promise<{ matched: number; stillPending: number }> {
  const open = await deps.db.query<OpenRefund>(
    `SELECT r.id, p.provider, r.provider_refund_id
     FROM refunds r JOIN payments p ON p.id = r.payment_id
     WHERE r.status = 'pending' AND r.provider_refund_id IS NOT NULL AND p.provider = $1
       AND (r.provider_refund_id = $2 OR p.reference = $3 OR p.provider_transaction_id = $4)`,
    [
      providerName,
      event.providerRefundId ?? null,
      event.reference,
      event.providerTransactionId ?? null,
    ],
  );
  let stillPending = 0;
  for (const refund of open.rows) {
    if ((await refreshRefund(deps, refund)) === 'pending') stillPending += 1;
  }
  return { matched: open.rows.length, stillPending };
}

/** Open refunds old enough that their webhook should have arrived by now. */
export async function findOpenRefunds(
  db: Queryable,
  minAgeSeconds: number,
  limit: number,
): Promise<OpenRefund[]> {
  const result = await db.query<OpenRefund>(
    `SELECT r.id, p.provider, r.provider_refund_id
     FROM refunds r JOIN payments p ON p.id = r.payment_id
     WHERE r.status = 'pending' AND r.provider_refund_id IS NOT NULL
       AND r.created_at <= now() - make_interval(secs => $1)
     ORDER BY r.created_at
     LIMIT $2`,
    [minAgeSeconds, limit],
  );
  return result.rows;
}
