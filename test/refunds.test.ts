import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { reconcilePending } from '../src/reconcile.ts';
import {
  auth,
  balanceOf,
  createHarness,
  createPaymentVia,
  refundWebhookFor,
  resetDatabase,
  webhookFor,
  type CreatedPayment,
  type Harness,
} from './helpers.ts';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.close());
beforeEach(async () => {
  await resetDatabase(h.db);
  Object.assign(h.gateway.state, {
    down: false,
    refundCalls: 0,
    refundMode: 'done',
    rejectRefunds: false,
    dropRefundResponse: false,
    refundAmountOverride: null,
  });
});

interface RefundBody {
  id: string;
  paymentId: string;
  amount: number;
  status: string;
  failureReason: string | null;
}

/** A payment of NGN 1,500.00 that the customer has paid, with a NGN 22.50 fee. */
const paid = async (key: string, overrides: Record<string, unknown> = {}) => {
  const payment = (await createPaymentVia(h.app, key, overrides)).json() as CreatedPayment;
  const provider = payment.provider;
  h.gateway.resolve(payment.reference, {
    status: provider === 'paystack' ? 'success' : 'successful',
    feeMinor: 2_250n,
  });
  await h.app.inject(webhookFor(provider, h.gateway, payment.reference));
  return payment;
};

const refund = (paymentId: string, key: string, body: Record<string, unknown> = {}) =>
  h.app.inject({
    method: 'POST',
    url: `/payments/${paymentId}/refunds`,
    headers: { ...auth, 'idempotency-key': key },
    payload: body,
  });

const getRefund = async (id: string): Promise<RefundBody> =>
  (await h.app.inject({ url: `/refunds/${id}`, headers: auth })).json();

const refundTransactions = async (): Promise<number> =>
  (
    await h.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ledger_transactions WHERE kind = 'refund_processed'`,
    )
  ).rows[0]?.n ?? -1;

const trialBalance = async () =>
  (await h.app.inject({ url: '/ledger/trial-balance', headers: auth })).json() as {
    debits: number;
    credits: number;
    balanced: boolean;
  };

describe('refunding a payment', () => {
  it('refunds in full and reverses the ledger', async () => {
    const payment = await paid('full');
    const response = await refund(payment.id, 'r-full');

    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ amount: 150_000, status: 'succeeded' });
    expect(h.gateway.refundsFor(payment.reference)).toHaveLength(1);

    // The merchant is owed nothing. The fee is not returned, so we are out of
    // pocket by it: the provider holds 22.50 less than zero of our money.
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(0);
    expect(await balanceOf(h.app, 'clearing:paystack')).toBe(-2_250);
    expect(await balanceOf(h.app, 'fees:provider')).toBe(2_250);
    expect((await trialBalance()).balanced).toBe(true);
  });

  it('refunds in parts, up to what was paid and no further', async () => {
    const payment = await paid('parts');

    expect((await refund(payment.id, 'p1', { amount: 100_000 })).statusCode).toBe(201);
    expect((await refund(payment.id, 'p2', { amount: 30_000 })).statusCode).toBe(201);

    const tooMuch = await refund(payment.id, 'p3', { amount: 20_001 });
    expect(tooMuch.statusCode).toBe(422);
    expect(tooMuch.json()).toEqual({ error: 'amount_exceeds_refundable' });
    expect(h.gateway.state.refundCalls).toBe(2);

    // With no amount, the remainder is refunded.
    const rest = await refund(payment.id, 'p4');
    expect(rest.json()).toMatchObject({ amount: 20_000, status: 'succeeded' });
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(0);

    expect((await refund(payment.id, 'p5')).json()).toEqual({ error: 'amount_exceeds_refundable' });
  });

  it('refuses to refund a payment that was never paid', async () => {
    const payment = (await createPaymentVia(h.app, 'unpaid')).json() as CreatedPayment;
    const response = await refund(payment.id, 'r-unpaid');
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'payment_not_refundable' });
    expect(h.gateway.state.refundCalls).toBe(0);
  });

  it('answers 404 for a payment that does not exist', async () => {
    const response = await refund('00000000-0000-4000-8000-000000000000', 'r-missing');
    expect(response.statusCode).toBe(404);
  });

  it.each([
    ['a fractional amount', { amount: 10.5 }],
    ['a zero amount', { amount: 0 }],
    ['a negative amount', { amount: -1 }],
    ['an unexpected field', { amount: 100, to: 'someone-else' }],
  ])('rejects %s', async (name, body) => {
    const payment = await paid(`bad-${name}`);
    expect((await refund(payment.id, `r-${name}`, body)).statusCode).toBe(400);
    expect(h.gateway.state.refundCalls).toBe(0);
  });

  it('requires an idempotency key and the API key', async () => {
    const payment = await paid('guards');
    const url = `/payments/${payment.id}/refunds`;
    expect((await h.app.inject({ method: 'POST', url, headers: auth, payload: {} })).statusCode).toBe(400);
    expect(
      (await h.app.inject({ method: 'POST', url, headers: { 'idempotency-key': 'k' }, payload: {} }))
        .statusCode,
    ).toBe(401);
    expect(h.gateway.state.refundCalls).toBe(0);
  });
});

describe('refund safety', () => {
  it('returns the first response again for a retried request', async () => {
    const payment = await paid('retry');
    const first = await refund(payment.id, 'same-key', { amount: 50_000 });
    const second = await refund(payment.id, 'same-key', { amount: 50_000 });

    expect(second.headers['idempotent-replay']).toBe('true');
    expect(second.json()).toEqual(first.json());
    expect(h.gateway.state.refundCalls).toBe(1);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(100_000);
  });

  it('refunds once when ten full refunds are requested at the same moment', async () => {
    const payment = await paid('stampede');
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) => refund(payment.id, `stampede-${i}`)),
    );
    const codes = responses.map((r) => r.statusCode).sort();

    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c === 422)).toHaveLength(9);
    expect(h.gateway.state.refundCalls).toBe(1);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(0);
  });

  it('never refunds more than was paid when partial refunds race', async () => {
    const payment = await paid('race');
    // Five refunds of 400.00 against 1,500.00: only three can fit.
    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) => refund(payment.id, `race-${i}`, { amount: 40_000 })),
    );

    expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(3);
    expect(responses.filter((r) => r.statusCode === 422)).toHaveLength(2);
    const sent = h.gateway.refundsFor(payment.reference).reduce((sum, r) => sum + r.amountMinor, 0n);
    expect(sent).toBe(120_000n);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(30_000);
  });

  it('frees the amount again when the provider refuses the refund', async () => {
    const payment = await paid('refused');
    h.gateway.state.rejectRefunds = true;
    const refused = await refund(payment.id, 'refused-1');
    expect(refused.statusCode).toBe(422);
    expect(refused.json()).toMatchObject({ status: 'failed', failureReason: 'rejected_by_provider' });
    expect(await refundTransactions()).toBe(0);

    h.gateway.state.rejectRefunds = false;
    expect((await refund(payment.id, 'refused-2')).json()).toMatchObject({
      amount: 150_000,
      status: 'succeeded',
    });
  });

  it('holds the amount when it cannot tell whether the provider acted', async () => {
    const payment = await paid('outage');
    h.gateway.state.down = true;
    const first = await refund(payment.id, 'outage-1');
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({
      status: 'unknown',
      failureReason: 'provider_outcome_unknown',
    });

    h.gateway.state.down = false;
    // The same key keeps answering "unknown" and does not call the provider again.
    const retried = await refund(payment.id, 'outage-1');
    expect(retried.statusCode).toBe(202);
    expect(retried.headers['idempotent-replay']).toBe('true');
    // A fresh request cannot have the held amount either.
    expect((await refund(payment.id, 'outage-2')).json()).toEqual({
      error: 'amount_exceeds_refundable',
    });
    expect(h.gateway.state.refundCalls).toBe(0);
    expect(await refundTransactions()).toBe(0);
  });

  it('does not refund twice when the provider acted but its response was lost', async () => {
    const payment = await paid('lost-response');
    h.gateway.state.dropRefundResponse = true;
    expect((await refund(payment.id, 'lost-1')).statusCode).toBe(202);

    h.gateway.state.dropRefundResponse = false;
    await refund(payment.id, 'lost-1');
    await refund(payment.id, 'lost-2');

    // The provider really did refund the customer, exactly once.
    expect(h.gateway.refundsFor(payment.reference)).toHaveLength(1);
  });

  it('does not post the ledger when the provider refunded a different amount', async () => {
    const payment = await paid('wrong-amount');
    h.gateway.state.refundAmountOverride = 149_000n;

    const response = await refund(payment.id, 'wrong-amount-1');
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({
      status: 'unknown',
      failureReason: 'refunded_amount_mismatch',
    });
    expect(await refundTransactions()).toBe(0);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(150_000);
  });
});

describe('refunds the provider finishes later', () => {
  const pendingRefund = async (key: string, overrides: Record<string, unknown> = {}) => {
    const payment = await paid(key, overrides);
    h.gateway.state.refundMode = 'pending';
    const response = await refund(payment.id, `${key}-refund`);
    expect(response.statusCode).toBe(201);
    const body = response.json() as RefundBody;
    expect(body.status).toBe('pending');
    const atProvider = h.gateway.refundsFor(payment.reference)[0];
    if (!atProvider) throw new Error('the fake provider recorded no refund');
    return { payment, body, atProvider };
  };

  it('posts nothing until the provider has processed the refund', async () => {
    await pendingRefund('not-yet');
    expect(await refundTransactions()).toBe(0);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(150_000);
  });

  it('completes on the provider webhook, once', async () => {
    const { body, atProvider } = await pendingRefund('webhook');
    h.gateway.setRefundStatus(atProvider.id, 'processed');
    const delivery = refundWebhookFor(atProvider);

    expect((await h.app.inject(delivery)).json()).toEqual({ outcome: 'refund_updated' });
    expect((await h.app.inject(delivery)).json()).toEqual({ outcome: 'duplicate' });

    expect((await getRefund(body.id)).status).toBe('succeeded');
    expect(await refundTransactions()).toBe(1);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(0);
  });

  it('frees the amount when the provider reports the refund failed', async () => {
    const { payment, body, atProvider } = await pendingRefund('fails-later');
    h.gateway.setRefundStatus(atProvider.id, 'failed');
    await h.app.inject(refundWebhookFor(atProvider));

    expect(await getRefund(body.id)).toMatchObject({
      status: 'failed',
      failureReason: 'failed_at_provider',
    });
    expect(await refundTransactions()).toBe(0);

    h.gateway.state.refundMode = 'done';
    expect((await refund(payment.id, 'second-try')).json()).toMatchObject({ status: 'succeeded' });
  });

  it('ignores what a webhook claims and asks the provider instead', async () => {
    const { body, atProvider } = await pendingRefund('claims-processed');
    // Correctly signed, says "processed". The provider itself still says pending.
    const response = await h.app.inject(refundWebhookFor(atProvider, 'processed'));

    expect(response.statusCode).toBe(503);
    expect((await getRefund(body.id)).status).toBe('pending');
    expect(await refundTransactions()).toBe(0);
  });

  it('is completed by the sweep when no webhook arrives', async () => {
    const { body, atProvider } = await pendingRefund('swept');
    h.gateway.setRefundStatus(atProvider.id, 'processed');
    await h.db.query(`UPDATE refunds SET created_at = now() - interval '10 minutes'`);

    const result = await reconcilePending({ db: h.db, providers: h.providers });
    expect(result).toMatchObject({ refundsChecked: 1, refundsClosed: 1, errors: 0 });
    expect((await getRefund(body.id)).status).toBe('succeeded');
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(0);
  });

  it('posts once when the webhook and the sweep finish the same refund together', async () => {
    const { atProvider } = await pendingRefund('together');
    h.gateway.setRefundStatus(atProvider.id, 'processed');
    await h.db.query(`UPDATE refunds SET created_at = now() - interval '10 minutes'`);

    await Promise.all([
      reconcilePending({ db: h.db, providers: h.providers }),
      h.app.inject(refundWebhookFor(atProvider)),
      h.app.inject(refundWebhookFor(atProvider)),
    ]);
    expect(await refundTransactions()).toBe(1);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(0);
    expect((await trialBalance()).balanced).toBe(true);
  });

  it('completes a Flutterwave refund from its notification', async () => {
    const { body, atProvider } = await pendingRefund('flw-later', { provider: 'flutterwave' });
    h.gateway.setRefundStatus(atProvider.id, 'completed');

    expect((await h.app.inject(refundWebhookFor(atProvider))).json()).toEqual({
      outcome: 'refund_updated',
    });
    expect((await getRefund(body.id)).status).toBe('succeeded');
    expect(await balanceOf(h.app, 'clearing:flutterwave')).toBe(-2_250);
  });
});

describe('Flutterwave refunds', () => {
  it('sends no amount for a full refund, so odd kobo amounts still work', async () => {
    const payment = await paid('flw-full', { provider: 'flutterwave', amount: 150_050 });
    const response = await refund(payment.id, 'flw-full-1');

    expect(response.json()).toMatchObject({ amount: 150_050, status: 'succeeded' });
    const [sent] = h.gateway.refundsFor(payment.reference);
    expect(sent?.sentAmount).toBeUndefined();
    expect(sent?.amountMinor).toBe(150_050n);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(0);
  });

  it('sends a partial refund in whole naira', async () => {
    const payment = await paid('flw-part', { provider: 'flutterwave' });
    const response = await refund(payment.id, 'flw-part-1', { amount: 50_000 });

    expect(response.json()).toMatchObject({ amount: 50_000, status: 'succeeded' });
    expect(h.gateway.refundsFor(payment.reference)[0]?.sentAmount).toBe(500);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(100_000);
  });

  it('refuses a partial refund it cannot express in whole naira', async () => {
    const payment = await paid('flw-kobo', { provider: 'flutterwave' });
    const response = await refund(payment.id, 'flw-kobo-1', { amount: 50_050 });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({ error: 'amount_not_supported_by_provider' });
    expect(h.gateway.state.refundCalls).toBe(0);
  });
});
