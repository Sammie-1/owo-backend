import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { reconcilePending } from '../src/reconcile.ts';
import {
  auth,
  balanceOf,
  createHarness,
  createPaymentVia,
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
  h.gateway.state.down = false;
  h.gateway.state.verifyCalls = 0;
});

const pay = async (key: string, overrides: Record<string, unknown> = {}) =>
  (await createPaymentVia(h.app, key, overrides)).json() as CreatedPayment;

const getPayment = async (id: string): Promise<CreatedPayment> =>
  (await h.app.inject({ url: `/payments/${id}`, headers: auth })).json();

/** Makes a payment look as if it was created some time ago. */
const age = (id: string, seconds: number) =>
  h.db.query(`UPDATE payments SET created_at = now() - make_interval(secs => $2) WHERE id = $1`, [
    id,
    seconds,
  ]);

const sweep = (options = {}) =>
  reconcilePending({ db: h.db, providers: h.providers }, { minAgeSeconds: 120, ...options });

const ledgerTransactions = async (): Promise<number> =>
  (await h.db.query<{ n: number }>('SELECT count(*)::int AS n FROM ledger_transactions')).rows[0]
    ?.n ?? -1;

describe('reconciliation', () => {
  it('settles a paid payment whose webhook never arrived', async () => {
    const payment = await pay('lost-webhook');
    h.gateway.resolve(payment.reference, { status: 'success', feeMinor: 2_250n });
    await age(payment.id, 600);

    const result = await sweep();
    expect(result).toMatchObject({ ran: true, checked: 1, settled: 1, errors: 0 });

    expect(await getPayment(payment.id)).toMatchObject({ status: 'succeeded', fee: 2_250 });
    expect(await balanceOf(h.app, 'clearing:paystack')).toBe(147_750);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(150_000);
  });

  it('leaves recent payments alone', async () => {
    const payment = await pay('fresh');
    h.gateway.resolve(payment.reference, { status: 'success' });

    const result = await sweep();
    expect(result).toMatchObject({ ran: true, checked: 0 });
    expect(h.gateway.state.verifyCalls).toBe(0);
    expect((await getPayment(payment.id)).status).toBe('pending');
  });

  it('marks a declined payment as failed', async () => {
    const payment = await pay('declined');
    h.gateway.resolve(payment.reference, { status: 'failed' });
    await age(payment.id, 600);

    expect(await sweep()).toMatchObject({ checked: 1, failed: 1 });
    expect(await getPayment(payment.id)).toMatchObject({
      status: 'failed',
      failureReason: 'declined_by_provider',
    });
    expect(await ledgerTransactions()).toBe(0);
  });

  it('applies the same amount check as the webhook', async () => {
    const payment = await pay('underpaid');
    h.gateway.resolve(payment.reference, { status: 'success', amountMinor: 100n });
    await age(payment.id, 600);

    expect(await sweep()).toMatchObject({ failed: 1, settled: 0 });
    expect((await getPayment(payment.id)).failureReason).toBe('amount_or_currency_mismatch');
    expect(await ledgerTransactions()).toBe(0);
  });

  it('does not fail an open checkout the customer has not paid yet', async () => {
    // Paystack reports an unpaid checkout as "abandoned" from the moment it opens.
    const payment = await pay('still-open');
    expect(h.gateway.charge(payment.reference).status).toBe('abandoned');
    await age(payment.id, 600);

    expect(await sweep()).toMatchObject({ checked: 1, stillPending: 1, failed: 0, expired: 0 });
    expect((await getPayment(payment.id)).status).toBe('pending');

    // The customer then pays, and the payment settles normally.
    h.gateway.resolve(payment.reference, { status: 'success' });
    expect((await h.app.inject(webhookFor('paystack', h.gateway, payment.reference))).json()).toEqual({
      outcome: 'settled',
    });
  });

  it('expires a checkout left unpaid for a day, and revives it if the money arrives', async () => {
    const payment = await pay('left-open');
    await age(payment.id, 25 * 60 * 60);

    expect(await sweep()).toMatchObject({ checked: 1, expired: 1 });
    expect(await getPayment(payment.id)).toMatchObject({
      status: 'failed',
      failureReason: 'expired_unpaid',
    });

    h.gateway.resolve(payment.reference, { status: 'success' });
    await h.app.inject(webhookFor('paystack', h.gateway, payment.reference));
    expect((await getPayment(payment.id)).status).toBe('succeeded');
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(150_000);
  });

  it('expires a payment the provider has never heard of, once it is old enough', async () => {
    const young = await pay('never-opened-young', { provider: 'flutterwave' });
    const old = await pay('never-opened-old', { provider: 'flutterwave' });
    h.gateway.forget(young.reference);
    h.gateway.forget(old.reference);
    await age(young.id, 600);
    await age(old.id, 25 * 60 * 60);

    expect(await sweep()).toMatchObject({ checked: 2, expired: 1, stillPending: 1 });
    expect((await getPayment(young.id)).status).toBe('pending');
    expect(await getPayment(old.id)).toMatchObject({
      status: 'failed',
      failureReason: 'expired_unpaid',
    });
  });

  it('still records money that arrives after a payment expired', async () => {
    const payment = await pay('late-payer', { provider: 'flutterwave' });
    h.gateway.forget(payment.reference);
    await age(payment.id, 25 * 60 * 60);
    await sweep();
    expect((await getPayment(payment.id)).failureReason).toBe('expired_unpaid');

    // The customer finally pays through the old checkout link.
    h.gateway.restore(payment.reference, { status: 'successful', feeMinor: 2_100n });
    const response = await h.app.inject(webhookFor('flutterwave', h.gateway, payment.reference));
    expect(response.json()).toEqual({ outcome: 'settled' });

    expect(await getPayment(payment.id)).toMatchObject({
      status: 'succeeded',
      failureReason: null,
    });
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(150_000);
  });

  it('does not revive a payment that failed for any other reason', async () => {
    const payment = await pay('declined-then-success');
    h.gateway.resolve(payment.reference, { status: 'failed' });
    await h.app.inject(webhookFor('paystack', h.gateway, payment.reference));

    h.gateway.resolve(payment.reference, { status: 'success' });
    await age(payment.id, 600);
    expect(await sweep()).toMatchObject({ checked: 0 });
    expect((await getPayment(payment.id)).status).toBe('failed');
    expect(await ledgerTransactions()).toBe(0);
  });

  it('posts once when the webhook and the sweep settle the same payment together', async () => {
    const payment = await pay('race');
    h.gateway.resolve(payment.reference, { status: 'success', feeMinor: 1_000n });
    await age(payment.id, 600);

    await Promise.all([
      sweep(),
      h.app.inject(webhookFor('paystack', h.gateway, payment.reference)),
      h.app.inject(webhookFor('paystack', h.gateway, payment.reference)),
    ]);

    expect((await getPayment(payment.id)).status).toBe('succeeded');
    expect(await ledgerTransactions()).toBe(1);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(150_000);
  });

  it('is safe to run twice', async () => {
    const payment = await pay('twice');
    h.gateway.resolve(payment.reference, { status: 'success' });
    await age(payment.id, 600);

    await sweep();
    expect(await sweep()).toMatchObject({ ran: true, checked: 0 });
    expect(await ledgerTransactions()).toBe(1);
  });

  it('lets only one of several simultaneous sweeps do the work', async () => {
    const payment = await pay('one-sweeper');
    h.gateway.resolve(payment.reference, { status: 'success' });
    await age(payment.id, 600);

    const results = await Promise.all([sweep(), sweep(), sweep(), sweep()]);
    expect(results.filter((r) => r.ran && r.checked === 1)).toHaveLength(1);
    expect(h.gateway.state.verifyCalls).toBe(1);
    expect(await ledgerTransactions()).toBe(1);
  });

  it('carries on past a provider outage and picks the payment up next time', async () => {
    const payment = await pay('outage');
    h.gateway.resolve(payment.reference, { status: 'success' });
    await age(payment.id, 600);

    h.gateway.state.down = true;
    expect(await sweep()).toMatchObject({ checked: 1, errors: 1, settled: 0 });
    expect((await getPayment(payment.id)).status).toBe('pending');

    h.gateway.state.down = false;
    expect(await sweep()).toMatchObject({ checked: 1, settled: 1, errors: 0 });
  });

  it('works through the oldest payments first, up to the limit', async () => {
    const first = await pay('oldest');
    const second = await pay('newer');
    for (const p of [first, second]) h.gateway.resolve(p.reference, { status: 'success' });
    await age(first.id, 900);
    await age(second.id, 600);

    expect(await sweep({ limit: 1 })).toMatchObject({ checked: 1, settled: 1 });
    expect((await getPayment(first.id)).status).toBe('succeeded');
    expect((await getPayment(second.id)).status).toBe('pending');
  });
});
