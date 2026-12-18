import { randomUUID } from 'node:crypto';

import { withTransaction, type Db, type Queryable, type Tx } from './db.ts';
import { postTransaction } from './ledger.ts';
import { refreshRefundsForEvent } from './refunds.ts';
import { minorToJson } from './money.ts';
import {
  ProviderError,
  type PaymentProvider,
  type ProviderName,
  type VerifiedCharge,
  type WebhookEvent,
} from './providers/types.ts';

export interface PaymentRow {
  id: string;
  reference: string;
  provider: ProviderName;
  amount_minor: bigint;
  currency: string;
  customer_email: string;
  status: 'pending' | 'succeeded' | 'failed';
  checkout_url: string | null;
  provider_transaction_id: string | null;
  fee_minor: bigint | null;
  failure_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export type Providers = Partial<Record<ProviderName, PaymentProvider>>;

export interface Deps {
  db: Db;
  providers: Providers;
}

/** The shape the API returns for a payment. */
export function toJson(row: PaymentRow) {
  return {
    id: row.id,
    reference: row.reference,
    provider: row.provider,
    amount: minorToJson(row.amount_minor),
    currency: row.currency.trim(),
    customerEmail: row.customer_email,
    status: row.status,
    checkoutUrl: row.checkout_url,
    fee: row.fee_minor === null ? null : minorToJson(row.fee_minor),
    failureReason: row.failure_reason,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function findPayment(db: Queryable, id: string): Promise<PaymentRow | null> {
  const result = await db.query<PaymentRow>('SELECT * FROM payments WHERE id = $1', [id]);
  return result.rows[0] ?? null;
}

export interface CreateInput {
  provider: ProviderName;
  amountMinor: bigint;
  currency: string;
  customerEmail: string;
}

/**
 * Records a pending payment, then asks the provider for a checkout page.
 *
 * The row is committed before the provider is called. If the call then fails
 * or the process dies, there is a record to reconcile against, instead of a
 * charge at the provider that nobody here has heard of.
 */
export async function createPayment(deps: Deps, input: CreateInput): Promise<PaymentRow> {
  const provider = deps.providers[input.provider];
  if (!provider) {
    throw new ProviderError(input.provider, 'provider is not configured');
  }

  const reference = `owo_${randomUUID().replaceAll('-', '')}`;
  const inserted = await deps.db.query<PaymentRow>(
    `INSERT INTO payments (reference, provider, amount_minor, currency, customer_email)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [reference, input.provider, input.amountMinor, input.currency, input.customerEmail],
  );
  const payment = inserted.rows[0];
  if (!payment) throw new Error('payment insert returned no row');

  try {
    const { checkoutUrl } = await provider.initialize({
      reference,
      amountMinor: input.amountMinor,
      currency: input.currency,
      customerEmail: input.customerEmail,
    });
    const updated = await deps.db.query<PaymentRow>(
      `UPDATE payments SET checkout_url = $2, updated_at = now() WHERE id = $1 RETURNING *`,
      [payment.id, checkoutUrl],
    );
    return updated.rows[0] ?? payment;
  } catch (error) {
    await deps.db.query(
      `UPDATE payments
       SET status = 'failed', failure_reason = 'provider_initialize_failed', updated_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [payment.id],
    );
    throw error;
  }
}

export type WebhookOutcome =
  | 'settled'
  | 'failed'
  | 'already_final'
  | 'duplicate'
  | 'ignored'
  | 'unknown_reference'
  | 'still_pending'
  | 'refund_updated';

/** Outcomes after which a redelivery of the same event has nothing left to do. */
const FINAL_OUTCOMES = new Set<string>([
  'settled',
  'failed',
  'already_final',
  'ignored',
  'unknown_reference',
  'refund_updated',
]);

export class WebhookAuthError extends Error {
  override name = 'WebhookAuthError';
}

/**
 * Handles one webhook delivery.
 *
 * Providers deliver at least once, out of order, and sometimes several copies
 * at the same moment. Three things keep that safe:
 *
 *   1. The payload is treated as a hint. The charge is fetched again from the
 *      provider's API with our secret key, and that answer is what is trusted.
 *   2. The payment row is locked (SELECT ... FOR UPDATE) and only moves out of
 *      `pending` once, so concurrent deliveries queue up behind each other.
 *   3. The ledger transaction has a unique dedupe key per payment, so even a
 *      bug above cannot post the money twice.
 *
 * If anything throws, the event stays unfinished and the provider's retry
 * will run it again.
 */
export async function handleWebhook(
  deps: Deps,
  providerName: ProviderName,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  body: unknown,
): Promise<WebhookOutcome> {
  const provider = deps.providers[providerName];
  if (!provider || !provider.isAuthentic(rawBody, headers)) {
    throw new WebhookAuthError('webhook signature check failed');
  }

  const event = provider.parseWebhook(body);

  await deps.db.query(
    `INSERT INTO webhook_events (provider, event_id, payload) VALUES ($1, $2, $3)
     ON CONFLICT (provider, event_id) DO NOTHING`,
    [providerName, event.eventId, JSON.stringify(body)],
  );
  const seen = await deps.db.query<{ outcome: string }>(
    'SELECT outcome FROM webhook_events WHERE provider = $1 AND event_id = $2',
    [providerName, event.eventId],
  );
  if (FINAL_OUTCOMES.has(seen.rows[0]?.outcome ?? '')) return 'duplicate';

  const outcome =
    event.kind === 'refund'
      ? await applyRefundEvent(deps, providerName, event)
      : await applyCharge(deps, provider, event.kind === 'charge', event.reference);
  await deps.db.query(
    'UPDATE webhook_events SET outcome = $3 WHERE provider = $1 AND event_id = $2',
    [providerName, event.eventId, outcome],
  );
  return outcome;
}

async function applyRefundEvent(
  deps: Deps,
  providerName: ProviderName,
  event: WebhookEvent,
): Promise<WebhookOutcome> {
  const { matched, stillPending } = await refreshRefundsForEvent(deps, providerName, event);
  if (matched === 0) return 'ignored';
  // Not final yet: leave the event open so a redelivery is processed again.
  return stillPending > 0 ? 'still_pending' : 'refund_updated';
}

async function applyCharge(
  deps: Deps,
  provider: PaymentProvider,
  isCharge: boolean,
  reference: string | null,
): Promise<WebhookOutcome> {
  if (!isCharge || !reference) return 'ignored';

  const known = await deps.db.query<{ id: string }>(
    'SELECT id FROM payments WHERE reference = $1 AND provider = $2',
    [reference, provider.name],
  );
  const paymentId = known.rows[0]?.id;
  if (!paymentId) return 'unknown_reference';

  // Outside any database transaction: never hold a row lock across a network call.
  const charge = await provider.verify(reference);
  if (!charge || charge.status === 'pending') return 'still_pending';

  return settleCharge(deps.db, paymentId, provider.name, charge);
}

/** Set by the reconciliation sweep on a payment nobody paid. See reconcile.ts. */
export const EXPIRED_UNPAID = 'expired_unpaid';

/** Applies a final answer from the provider to a payment, in one database transaction. */
export function settleCharge(
  db: Db,
  paymentId: string,
  providerName: ProviderName,
  charge: VerifiedCharge,
): Promise<WebhookOutcome> {
  return withTransaction(db, (tx) => settle(tx, paymentId, providerName, charge));
}

async function settle(
  tx: Tx,
  paymentId: string,
  providerName: ProviderName,
  charge: VerifiedCharge,
): Promise<WebhookOutcome> {
  const locked = await tx.query<PaymentRow>('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [
    paymentId,
  ]);
  const payment = locked.rows[0];
  if (!payment) return 'unknown_reference';
  // An expired payment can still be paid late through its old checkout link.
  // The money is real, so it is recorded rather than ignored.
  const expired = payment.status === 'failed' && payment.failure_reason === EXPIRED_UNPAID;
  if (payment.status !== 'pending' && !expired) return 'already_final';
  if (expired && charge.status !== 'succeeded') return 'already_final';

  const fail = async (reason: string): Promise<WebhookOutcome> => {
    await tx.query(
      `UPDATE payments SET status = 'failed', failure_reason = $2, updated_at = now() WHERE id = $1`,
      [paymentId, reason],
    );
    return 'failed';
  };

  if (charge.status === 'failed') return fail('declined_by_provider');

  // The customer must have paid exactly what was asked, in the same currency.
  // A mismatch is how an attacker pays 1 kobo for a 1,000,000 kobo order.
  if (charge.amountMinor !== payment.amount_minor || charge.currency !== payment.currency.trim()) {
    return fail('amount_or_currency_mismatch');
  }
  if (charge.feeMinor < 0n || charge.feeMinor >= charge.amountMinor) {
    return fail('implausible_fee');
  }

  await tx.query(
    `UPDATE payments
     SET status = 'succeeded', fee_minor = $2, provider_transaction_id = $3,
         failure_reason = NULL, updated_at = now()
     WHERE id = $1`,
    [paymentId, charge.feeMinor, charge.providerTransactionId],
  );

  // The provider now holds the customer's money minus its fee; the full
  // amount is owed to the merchant; the fee is our cost.
  const net = charge.amountMinor - charge.feeMinor;
  await postTransaction(tx, {
    kind: 'payment_captured',
    dedupeKey: `payment:${paymentId}:captured`,
    paymentId,
    entries: [
      { account: `clearing:${providerName}`, direction: 'debit', amountMinor: net },
      ...(charge.feeMinor > 0n
        ? [{ account: 'fees:provider', direction: 'debit' as const, amountMinor: charge.feeMinor }]
        : []),
      { account: 'merchant:payable', direction: 'credit', amountMinor: charge.amountMinor },
    ],
  });
  return 'settled';
}
