import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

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
  h.gateway.state.initializeCalls = 0;
  h.gateway.state.verifyCalls = 0;
});

const count = async (table: string): Promise<number> => {
  const result = await h.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
  return result.rows[0]?.n ?? -1;
};

const getPayment = async (id: string): Promise<CreatedPayment> =>
  (await h.app.inject({ url: `/payments/${id}`, headers: auth })).json();

describe('creating a payment', () => {
  it('records the payment and returns a checkout link', async () => {
    const response = await createPaymentVia(h.app, 'key-1');
    expect(response.statusCode).toBe(201);
    const payment = response.json() as CreatedPayment;
    expect(payment).toMatchObject({ provider: 'paystack', amount: 150_000, status: 'pending' });
    expect(payment.checkoutUrl).toBe(`https://checkout.paystack.test/${payment.reference}`);
    // Paystack was sent kobo, unchanged.
    expect(h.gateway.charge(payment.reference).amountMinor).toBe(150_000n);
  });

  it('rejects a call without the API key', async () => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/payments',
      headers: { 'idempotency-key': 'k' },
      payload: {},
    });
    expect(response.statusCode).toBe(401);
    expect(await count('payments')).toBe(0);
  });

  it('requires an idempotency key', async () => {
    const response = await h.app.inject({
      method: 'POST',
      url: '/payments',
      headers: auth,
      payload: { provider: 'paystack', amount: 1000, currency: 'NGN', customerEmail: 'a@example.com' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'idempotency_key_required' });
  });

  it.each([
    ['a fractional amount', { amount: 1500.5 }],
    ['a zero amount', { amount: 0 }],
    ['a negative amount', { amount: -100 }],
    ['an amount sent as text', { amount: '1500' }],
    ['an unsupported currency', { currency: 'USD' }],
    ['an unknown provider', { provider: 'stripe' }],
    ['a malformed email', { customerEmail: 'not-an-email' }],
    ['an unexpected field', { status: 'succeeded' }],
  ])('rejects %s', async (_name, overrides) => {
    const response = await createPaymentVia(h.app, `bad-${_name}`, overrides);
    expect(response.statusCode).toBe(400);
    expect(await count('payments')).toBe(0);
    expect(h.gateway.state.initializeCalls).toBe(0);
  });
});

describe('idempotency', () => {
  it('returns the first response again for a retried request', async () => {
    const first = await createPaymentVia(h.app, 'retry');
    const second = await createPaymentVia(h.app, 'retry');

    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replay']).toBe('true');
    expect(second.json()).toEqual(first.json());
    expect(await count('payments')).toBe(1);
    expect(h.gateway.state.initializeCalls).toBe(1);
  });

  it('creates one payment when twenty identical requests arrive at once', async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => createPaymentVia(h.app, 'burst')),
    );
    const codes = responses.map((r) => r.statusCode);

    // Each request either created the payment, replayed it, or was told to wait.
    expect(codes.every((c) => c === 201 || c === 409)).toBe(true);
    expect(codes).toContain(201);
    expect(await count('payments')).toBe(1);
    expect(h.gateway.state.initializeCalls).toBe(1);

    const ids = new Set(
      responses.filter((r) => r.statusCode === 201).map((r) => (r.json() as CreatedPayment).id),
    );
    expect(ids.size).toBe(1);
  });

  it('refuses a key that is reused for a different request', async () => {
    await createPaymentVia(h.app, 'reused');
    const other = await createPaymentVia(h.app, 'reused', { amount: 999_999 });
    expect(other.statusCode).toBe(422);
    expect(await count('payments')).toBe(1);
  });

  it('lets the client retry with the same key after the provider was down', async () => {
    h.gateway.state.down = true;
    const failed = await createPaymentVia(h.app, 'outage');
    expect(failed.statusCode).toBe(502);

    h.gateway.state.down = false;
    const retried = await createPaymentVia(h.app, 'outage');
    expect(retried.statusCode).toBe(201);

    // The failed attempt is kept as a record; nothing is silently dropped.
    const rows = await h.db.query<{ status: string; failure_reason: string | null }>(
      'SELECT status, failure_reason FROM payments ORDER BY created_at',
    );
    expect(rows.rows).toEqual([
      { status: 'failed', failure_reason: 'provider_initialize_failed' },
      { status: 'pending', failure_reason: null },
    ]);
  });
});

describe('webhooks', () => {
  const pay = async (key: string, overrides: Record<string, unknown> = {}) =>
    (await createPaymentVia(h.app, key, overrides)).json() as CreatedPayment;

  it('settles a payment and posts it to the ledger', async () => {
    const payment = await pay('settle');
    h.gateway.resolve(payment.reference, { status: 'success', feeMinor: 2_250n });

    const response = await h.app.inject(webhookFor('paystack', h.gateway, payment.reference));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ outcome: 'settled' });

    expect(await getPayment(payment.id)).toMatchObject({ status: 'succeeded', fee: 2_250 });
    expect(await balanceOf(h.app, 'clearing:paystack')).toBe(147_750);
    expect(await balanceOf(h.app, 'fees:provider')).toBe(2_250);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(150_000);

    const trial = await h.app.inject({ url: '/ledger/trial-balance', headers: auth });
    expect(trial.json()).toEqual({ debits: 150_000, credits: 150_000, balanced: true });
  });

  it('rejects a webhook with a bad signature and changes nothing', async () => {
    const payment = await pay('forged-signature');
    h.gateway.resolve(payment.reference, { status: 'success' });
    const delivery = webhookFor('paystack', h.gateway, payment.reference);

    const response = await h.app.inject({
      ...delivery,
      headers: { ...delivery.headers, 'x-paystack-signature': 'ab'.repeat(64) },
    });
    expect(response.statusCode).toBe(401);
    expect((await getPayment(payment.id)).status).toBe('pending');
    expect(await count('webhook_events')).toBe(0);
    expect(await count('ledger_entries')).toBe(0);
  });

  it('rejects a webhook whose body was altered after signing', async () => {
    const payment = await pay('tampered');
    h.gateway.resolve(payment.reference, { status: 'success' });
    const delivery = webhookFor('paystack', h.gateway, payment.reference);

    const response = await h.app.inject({
      ...delivery,
      payload: delivery.payload.replace('150000', '150001'),
    });
    expect(response.statusCode).toBe(401);
    expect(await count('ledger_entries')).toBe(0);
  });

  it('posts to the ledger once when the same event is delivered twice', async () => {
    const payment = await pay('redelivered');
    h.gateway.resolve(payment.reference, { status: 'success', feeMinor: 1_000n });
    const delivery = webhookFor('paystack', h.gateway, payment.reference);

    expect((await h.app.inject(delivery)).json()).toEqual({ outcome: 'settled' });
    expect((await h.app.inject(delivery)).json()).toEqual({ outcome: 'duplicate' });

    expect(await count('ledger_transactions')).toBe(1);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(150_000);
  });

  it('posts to the ledger once when ten copies arrive at the same moment', async () => {
    const payment = await pay('stampede');
    h.gateway.resolve(payment.reference, { status: 'success', feeMinor: 1_000n });
    const delivery = webhookFor('paystack', h.gateway, payment.reference);

    const responses = await Promise.all(Array.from({ length: 10 }, () => h.app.inject(delivery)));
    expect(responses.every((r) => r.statusCode === 200)).toBe(true);
    const outcomes = responses.map((r) => (r.json() as { outcome: string }).outcome);
    expect(outcomes.filter((o) => o === 'settled')).toHaveLength(1);

    expect(await count('ledger_transactions')).toBe(1);
    expect(await count('ledger_entries')).toBe(3);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(150_000);
  });

  it('trusts the provider, not the payload: a signed "success" for a failed charge fails', async () => {
    const payment = await pay('says-success');
    h.gateway.resolve(payment.reference, { status: 'failed' });

    const response = await h.app.inject(webhookFor('paystack', h.gateway, payment.reference));
    expect(response.json()).toEqual({ outcome: 'failed' });
    expect(await getPayment(payment.id)).toMatchObject({
      status: 'failed',
      failureReason: 'declined_by_provider',
    });
    expect(await count('ledger_entries')).toBe(0);
  });

  it('fails a payment when the customer paid a different amount', async () => {
    const payment = await pay('underpaid');
    h.gateway.resolve(payment.reference, { status: 'success', amountMinor: 100n });

    const response = await h.app.inject(webhookFor('paystack', h.gateway, payment.reference));
    expect(response.json()).toEqual({ outcome: 'failed' });
    expect(await getPayment(payment.id)).toMatchObject({
      status: 'failed',
      failureReason: 'amount_or_currency_mismatch',
    });
    expect(await count('ledger_entries')).toBe(0);
  });

  it('fails a payment when the charge was made in another currency', async () => {
    const payment = await pay('wrong-currency');
    h.gateway.resolve(payment.reference, { status: 'success', currency: 'GHS' });

    await h.app.inject(webhookFor('paystack', h.gateway, payment.reference));
    expect((await getPayment(payment.id)).failureReason).toBe('amount_or_currency_mismatch');
    expect(await count('ledger_entries')).toBe(0);
  });

  it('asks for redelivery while the provider still reports the charge as pending', async () => {
    const payment = await pay('not-yet');
    const delivery = webhookFor('paystack', h.gateway, payment.reference);

    expect((await h.app.inject(delivery)).statusCode).toBe(503);
    expect((await getPayment(payment.id)).status).toBe('pending');

    // The redelivery is processed, not skipped as a duplicate.
    h.gateway.resolve(payment.reference, { status: 'success' });
    expect((await h.app.inject(delivery)).json()).toEqual({ outcome: 'settled' });
    expect((await getPayment(payment.id)).status).toBe('succeeded');
  });

  it('answers 5xx when the provider cannot be reached, then settles on redelivery', async () => {
    const payment = await pay('verify-outage');
    h.gateway.resolve(payment.reference, { status: 'success' });
    const delivery = webhookFor('paystack', h.gateway, payment.reference);

    h.gateway.state.down = true;
    expect((await h.app.inject(delivery)).statusCode).toBe(500);
    expect((await getPayment(payment.id)).status).toBe('pending');

    h.gateway.state.down = false;
    expect((await h.app.inject(delivery)).json()).toEqual({ outcome: 'settled' });
  });

  it('acknowledges an event for a reference it never issued', async () => {
    const payment = await pay('known');
    // A Paystack reference arriving on the Flutterwave endpoint is not ours to settle.
    const response = await h.app.inject(webhookFor('flutterwave', h.gateway, payment.reference));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ outcome: 'unknown_reference' });
    expect(h.gateway.state.verifyCalls).toBe(0);
    expect((await getPayment(payment.id)).status).toBe('pending');
  });

  it('settles a Flutterwave payment, converting major units at the boundary', async () => {
    const payment = await pay('flw', { provider: 'flutterwave', amount: 150_050 });
    // Flutterwave was asked for "1500.50", not 150050.
    expect(h.gateway.charge(payment.reference).amountMinor).toBe(150_050n);
    h.gateway.resolve(payment.reference, { status: 'successful', feeMinor: 2_101n });

    const response = await h.app.inject(webhookFor('flutterwave', h.gateway, payment.reference));
    expect(response.json()).toEqual({ outcome: 'settled' });

    expect(await getPayment(payment.id)).toMatchObject({ status: 'succeeded', fee: 2_101 });
    expect(await balanceOf(h.app, 'clearing:flutterwave')).toBe(147_949);
    expect(await balanceOf(h.app, 'fees:provider')).toBe(2_101);
    expect(await balanceOf(h.app, 'merchant:payable')).toBe(150_050);
    expect(await balanceOf(h.app, 'clearing:paystack')).toBe(0);
  });

  it('rejects a Flutterwave webhook without the shared secret hash', async () => {
    const payment = await pay('flw-forged', { provider: 'flutterwave' });
    h.gateway.resolve(payment.reference, { status: 'successful' });
    const delivery = webhookFor('flutterwave', h.gateway, payment.reference);

    const response = await h.app.inject({
      ...delivery,
      headers: { 'content-type': 'application/json', 'verif-hash': 'wrong' },
    });
    expect(response.statusCode).toBe(401);
    expect((await getPayment(payment.id)).status).toBe('pending');
  });

  it('keeps the books balanced across a mix of outcomes', async () => {
    const paid = await pay('mix-1');
    const declined = await pay('mix-2', { amount: 80_000 });
    const viaFlutterwave = await pay('mix-3', { provider: 'flutterwave', amount: 25_075 });
    h.gateway.resolve(paid.reference, { status: 'success', feeMinor: 2_250n });
    h.gateway.resolve(declined.reference, { status: 'failed' });
    h.gateway.resolve(viaFlutterwave.reference, { status: 'successful', feeMinor: 351n });

    await h.app.inject(webhookFor('paystack', h.gateway, paid.reference));
    await h.app.inject(webhookFor('paystack', h.gateway, declined.reference));
    await h.app.inject(webhookFor('flutterwave', h.gateway, viaFlutterwave.reference));

    expect(await balanceOf(h.app, 'merchant:payable')).toBe(175_075);
    expect(await balanceOf(h.app, 'fees:provider')).toBe(2_601);
    const trial = await h.app.inject({ url: '/ledger/trial-balance', headers: auth });
    expect(trial.json()).toEqual({ debits: 175_075, credits: 175_075, balanced: true });
  });
});
