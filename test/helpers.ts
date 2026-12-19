import { createHmac } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { inject } from 'vitest';

import { buildApp } from '../src/app.ts';
import { createPool, type Db } from '../src/db.ts';
import { minorToMajor } from '../src/money.ts';
import { createFlutterwave } from '../src/providers/flutterwave.ts';
import { createPaystack } from '../src/providers/paystack.ts';
import type { Providers } from '../src/payments.ts';
import type { FetchLike, ProviderName } from '../src/providers/types.ts';

// Format-valid fakes. None of these is a real credential.
export const API_KEY = 'test-api-key';
export const PAYSTACK_KEY = 'sk_test_0000000000000000000000000000000000000000';
export const FLUTTERWAVE_KEY = 'flw-test-secret-not-a-real-key';
export const FLUTTERWAVE_HASH = 'test-webhook-hash';

const PAYSTACK_URL = 'https://paystack.test';
const FLUTTERWAVE_URL = 'https://flutterwave.test/v3';

interface Charge {
  id: number;
  reference: string;
  status: string;
  amountMinor: bigint;
  currency: string;
  feeMinor: bigint;
}

export interface FakeRefund {
  id: string;
  provider: ProviderName;
  reference: string;
  transactionId: number;
  amountMinor: bigint;
  status: string;
  /** The raw `amount` field Flutterwave was sent, or undefined when it was left out. */
  sentAmount?: unknown;
}

const flutterwaveRefundBody = (refund: FakeRefund) => ({
  id: Number(refund.id),
  tx_id: refund.transactionId,
  amount_refunded: Number(minorToMajor(refund.amountMinor)),
  status: refund.status,
});

/**
 * An in-memory stand-in for both providers' HTTP APIs. The real adapters run
 * against it unchanged, so request shapes, unit conversion and response
 * parsing are all exercised. It answers the way each provider's docs describe.
 */
export function createFakeGateway() {
  const charges = new Map<string, Charge>();
  const forgotten = new Map<string, Charge>();
  const refunds = new Map<string, FakeRefund>();
  const state = {
    down: false,
    initializeCalls: 0,
    verifyCalls: 0,
    nextId: 1000,
    refundCalls: 0,
    /** 'done': refunds are processed at once. 'pending': accepted, finished later. */
    refundMode: 'done' as 'done' | 'pending',
    /** The provider understands the request and refuses it. */
    rejectRefunds: false,
    /** The provider carries the refund out, but the response never reaches us. */
    dropRefundResponse: false,
    /** Makes the provider refund a different amount than it was asked to. */
    refundAmountOverride: null as bigint | null,
  };

  const openRefund = (provider: ProviderName, charge: Charge, amountMinor: bigint): FakeRefund => {
    const done = state.refundMode === 'done';
    const refund: FakeRefund = {
      id: String(state.nextId++),
      provider,
      reference: charge.reference,
      transactionId: charge.id,
      amountMinor: state.refundAmountOverride ?? amountMinor,
      status:
        provider === 'paystack' ? (done ? 'processed' : 'pending') : done ? 'completed' : 'processing',
    };
    refunds.set(refund.id, refund);
    return refund;
  };

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const fetchImpl: FetchLike = async (url, init) => {
    if (state.down) throw new TypeError('fetch failed');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const { pathname, searchParams, origin } = new URL(url);

    if (origin === PAYSTACK_URL) {
      if (pathname === '/transaction/initialize') {
        state.initializeCalls += 1;
        const reference = String(body.reference);
        charges.set(reference, {
          id: state.nextId++,
          reference,
          // What Paystack reports for a checkout nobody has paid yet.
          status: 'abandoned',
          amountMinor: BigInt(body.amount as number),
          currency: String(body.currency),
          feeMinor: 0n,
        });
        return json(200, {
          status: true,
          data: { authorization_url: `https://checkout.paystack.test/${reference}`, reference },
        });
      }
      if (pathname.startsWith('/transaction/verify/')) {
        state.verifyCalls += 1;
        const charge = charges.get(decodeURIComponent(pathname.split('/').pop() ?? ''));
        if (!charge) return json(400, { status: false, message: 'Transaction reference not found' });
        return json(200, {
          status: true,
          data: {
            id: charge.id,
            reference: charge.reference,
            status: charge.status,
            amount: Number(charge.amountMinor),
            currency: charge.currency,
            fees: Number(charge.feeMinor),
          },
        });
      }
    }

    if (origin === PAYSTACK_URL && pathname === '/refund') {
      state.refundCalls += 1;
      if (state.rejectRefunds) return json(400, { status: false, message: 'Refund not allowed' });
      const charge = charges.get(String(body.transaction));
      if (!charge) return json(404, { status: false, message: 'Transaction not found' });
      const refund = openRefund('paystack', charge, BigInt(body.amount as number));
      if (state.dropRefundResponse) throw new TypeError('fetch failed');
      return json(200, {
        status: true,
        data: { id: Number(refund.id), amount: Number(refund.amountMinor), status: refund.status },
      });
    }
    if (origin === PAYSTACK_URL && pathname.startsWith('/refund/')) {
      const refund = refunds.get(pathname.split('/').pop() ?? '');
      if (!refund) return json(404, { status: false, message: 'Refund not found' });
      return json(200, {
        status: true,
        data: { id: Number(refund.id), amount: Number(refund.amountMinor), status: refund.status },
      });
    }

    const flwRefund = /^\/v3\/transactions\/(\d+)\/refund$/.exec(pathname);
    if (origin + '/v3' === FLUTTERWAVE_URL && flwRefund) {
      state.refundCalls += 1;
      if (state.rejectRefunds) {
        return json(400, { status: 'error', message: 'Refund amount is invalid', data: null });
      }
      const charge = [...charges.values()].find((c) => String(c.id) === flwRefund[1]);
      if (!charge) return json(400, { status: 'error', message: 'Transaction not found', data: null });
      // No amount means the whole charge. An amount is whole naira.
      const amountMinor =
        body.amount === undefined ? charge.amountMinor : BigInt(body.amount as number) * 100n;
      const refund = openRefund('flutterwave', charge, amountMinor);
      refund.sentAmount = body.amount;
      if (state.dropRefundResponse) throw new TypeError('fetch failed');
      return json(200, { status: 'success', data: flutterwaveRefundBody(refund) });
    }
    if (origin + '/v3' === FLUTTERWAVE_URL && pathname.startsWith('/v3/refunds/')) {
      const refund = refunds.get(pathname.split('/').pop() ?? '');
      if (!refund) {
        return json(400, { status: 'error', message: 'Error: Refund Id Not Found', data: null });
      }
      return json(200, { status: 'success', data: flutterwaveRefundBody(refund) });
    }

    if (origin + '/v3' === FLUTTERWAVE_URL) {
      if (pathname === '/v3/payments') {
        state.initializeCalls += 1;
        const reference = String(body.tx_ref);
        charges.set(reference, {
          id: state.nextId++,
          reference,
          status: 'pending',
          // Flutterwave takes major units; store what it would have understood.
          amountMinor: BigInt(Math.round(Number(body.amount) * 100)),
          currency: String(body.currency),
          feeMinor: 0n,
        });
        return json(200, {
          status: 'success',
          data: { link: `https://checkout.flutterwave.test/${reference}` },
        });
      }
      if (pathname === '/v3/transactions/verify_by_reference') {
        state.verifyCalls += 1;
        const charge = charges.get(searchParams.get('tx_ref') ?? '');
        if (!charge) return json(404, { status: 'error', message: 'No transaction was found' });
        return json(200, {
          status: 'success',
          data: {
            id: charge.id,
            tx_ref: charge.reference,
            status: charge.status,
            amount: Number(minorToMajor(charge.amountMinor)),
            currency: charge.currency,
            app_fee: Number(minorToMajor(charge.feeMinor)),
          },
        });
      }
    }
    return json(404, { message: `fake gateway has no route for ${url}` });
  };

  return {
    fetch: fetchImpl,
    state,
    /** Sets what the provider will report for a charge when asked to verify it. */
    resolve(reference: string, change: Partial<Omit<Charge, 'id' | 'reference'>>): Charge {
      const charge = charges.get(reference);
      if (!charge) throw new Error(`fake gateway has no charge ${reference}`);
      Object.assign(charge, change);
      return charge;
    },
    /** Makes the provider deny all knowledge of a charge, as if nobody opened the checkout. */
    forget(reference: string): void {
      const charge = charges.get(reference);
      if (!charge) throw new Error(`fake gateway has no charge ${reference}`);
      forgotten.set(reference, charge);
      charges.delete(reference);
    },
    /** The customer finally pays: the forgotten charge exists again. */
    restore(reference: string, change: Partial<Omit<Charge, 'id' | 'reference'>>): void {
      const charge = forgotten.get(reference);
      if (!charge) throw new Error(`fake gateway never forgot ${reference}`);
      forgotten.delete(reference);
      charges.set(reference, Object.assign(charge, change));
    },
    /** Every refund the provider was asked for against one payment. */
    refundsFor(reference: string): FakeRefund[] {
      return [...refunds.values()].filter((r) => r.reference === reference);
    },
    /** Moves a refund on at the provider, e.g. 'processed', 'failed', 'completed'. */
    setRefundStatus(id: string, status: string): void {
      const refund = refunds.get(id);
      if (!refund) throw new Error(`fake gateway has no refund ${id}`);
      refund.status = status;
    },
    charge(reference: string): Charge {
      const charge = charges.get(reference);
      if (!charge) throw new Error(`fake gateway has no charge ${reference}`);
      return charge;
    },
  };
}

export type FakeGateway = ReturnType<typeof createFakeGateway>;

export interface Harness {
  app: FastifyInstance;
  db: Db;
  gateway: FakeGateway;
  providers: Providers;
  close(): Promise<void>;
}

export async function createHarness(): Promise<Harness> {
  const db = createPool(inject('databaseUrl'));
  const gateway = createFakeGateway();
  const providers: Providers = {
    paystack: createPaystack({
      secretKey: PAYSTACK_KEY,
      baseUrl: PAYSTACK_URL,
      fetch: gateway.fetch,
    }),
    flutterwave: createFlutterwave({
      secretKey: FLUTTERWAVE_KEY,
      webhookHash: FLUTTERWAVE_HASH,
      redirectUrl: 'https://merchant.test/return',
      baseUrl: FLUTTERWAVE_URL,
      fetch: gateway.fetch,
    }),
  };
  const app = buildApp({ db, apiKey: API_KEY, providers });
  await app.ready();
  return {
    app,
    db,
    gateway,
    providers,
    async close() {
      await app.close();
      await db.end();
    },
  };
}

/** Empties everything except the chart of accounts. */
export async function resetDatabase(db: Db): Promise<void> {
  await db.query(
    `TRUNCATE payments, refunds, ledger_transactions, ledger_entries, idempotency_keys, webhook_events
     RESTART IDENTITY CASCADE`,
  );
}

export const auth = { authorization: `Bearer ${API_KEY}` };

export interface CreatedPayment {
  id: string;
  reference: string;
  provider: ProviderName;
  amount: number;
  status: string;
  checkoutUrl: string | null;
  fee: number | null;
  failureReason: string | null;
}

export async function createPaymentVia(
  app: FastifyInstance,
  key: string,
  overrides: Record<string, unknown> = {},
) {
  return app.inject({
    method: 'POST',
    url: '/payments',
    headers: { ...auth, 'idempotency-key': key },
    payload: {
      provider: 'paystack',
      amount: 150_000,
      currency: 'NGN',
      customerEmail: 'ada@example.com',
      ...overrides,
    },
  });
}

/** A webhook delivery exactly as the provider would send it, correctly signed. */
export function webhookFor(provider: ProviderName, gateway: FakeGateway, reference: string) {
  const charge = gateway.charge(reference);
  if (provider === 'paystack') {
    const payload = JSON.stringify({
      event: 'charge.success',
      data: { id: charge.id, reference, status: 'success', amount: Number(charge.amountMinor) },
    });
    return {
      method: 'POST' as const,
      url: '/webhooks/paystack',
      headers: {
        'content-type': 'application/json',
        'x-paystack-signature': createHmac('sha512', PAYSTACK_KEY).update(payload).digest('hex'),
      },
      payload,
    };
  }
  const payload = JSON.stringify({
    event: 'charge.completed',
    data: { id: charge.id, tx_ref: reference, status: 'successful' },
  });
  return {
    method: 'POST' as const,
    url: '/webhooks/flutterwave',
    headers: { 'content-type': 'application/json', 'verif-hash': FLUTTERWAVE_HASH },
    payload,
  };
}

export async function balanceOf(app: FastifyInstance, code: string): Promise<number> {
  const response = await app.inject({ url: `/accounts/${code}/balance`, headers: auth });
  return (response.json() as { balance: number }).balance;
}

/** A refund notification as the provider would send it, correctly signed. */
export function refundWebhookFor(refund: FakeRefund, claimedStatus = refund.status) {
  if (refund.provider === 'paystack') {
    const payload = JSON.stringify({
      event: `refund.${claimedStatus}`,
      data: {
        id: Number(refund.id),
        status: claimedStatus,
        transaction_reference: refund.reference,
        amount: Number(refund.amountMinor),
      },
    });
    return {
      method: 'POST' as const,
      url: '/webhooks/paystack',
      headers: {
        'content-type': 'application/json',
        'x-paystack-signature': createHmac('sha512', PAYSTACK_KEY).update(payload).digest('hex'),
      },
      payload,
    };
  }
  // Flutterwave's refund notification, with the field names its docs show.
  const payload = JSON.stringify({
    id: Number(refund.id),
    AmountRefunded: Number(minorToMajor(refund.amountMinor)),
    status: claimedStatus,
    TransactionId: refund.transactionId,
  });
  return {
    method: 'POST' as const,
    url: '/webhooks/flutterwave',
    headers: { 'content-type': 'application/json', 'verif-hash': FLUTTERWAVE_HASH },
    payload,
  };
}
