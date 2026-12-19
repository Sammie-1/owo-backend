/**
 * Runs the real provider adapters against Paystack's and Flutterwave's TEST
 * modes, to confirm what the fake gateway can only assume. No database and no
 * public URL are needed. It refuses to run with a live key.
 *
 *   npm run live-check                          # open a checkout, probe lookups
 *   npm run live-check -- verify <reference>    # after paying on the checkout page
 *   npm run live-check -- refund <reference>    # refund NGN 500.00 of a paid charge
 *
 * Nothing here moves real money: test keys only ever touch test balances.
 */
import { randomUUID } from 'node:crypto';

import { createFlutterwave } from '../src/providers/flutterwave.ts';
import { createPaystack } from '../src/providers/paystack.ts';
import { ProviderError, type PaymentProvider } from '../src/providers/types.ts';

const providers: PaymentProvider[] = [];
const skipped: string[] = [];

const paystackKey = process.env.PAYSTACK_SECRET_KEY ?? '';
if (!paystackKey) skipped.push('paystack (PAYSTACK_SECRET_KEY is empty)');
// Paystack test keys: sk_test_ (secret) or rk_test_ (restricted).
else if (!/^[sr]k_test_/.test(paystackKey)) refuse('PAYSTACK_SECRET_KEY');
else providers.push(createPaystack({ secretKey: paystackKey }));

const flutterwaveKey = process.env.FLUTTERWAVE_SECRET_KEY ?? '';
if (!flutterwaveKey) skipped.push('flutterwave (FLUTTERWAVE_SECRET_KEY is empty)');
else if (!flutterwaveKey.startsWith('FLWSECK_TEST')) refuse('FLUTTERWAVE_SECRET_KEY');
else {
  providers.push(
    createFlutterwave({
      secretKey: flutterwaveKey,
      webhookHash: process.env.FLUTTERWAVE_WEBHOOK_HASH ?? '',
      redirectUrl: process.env.CHECKOUT_REDIRECT_URL || 'https://example.com/paid',
    }),
  );
}

function refuse(name: string): never {
  console.error(`${name} is not a test key. This script only runs in test mode.`);
  process.exit(1);
}

/** Runs one step and reports it; a failure is printed, not thrown. */
async function step<T>(label: string, run: () => Promise<T>, show: (value: T) => string): Promise<T | undefined> {
  try {
    const value = await run();
    console.log(`  ok    ${label}: ${show(value)}`);
    return value;
  } catch (error) {
    const detail =
      error instanceof ProviderError
        ? `HTTP ${error.status ?? 'none'}, provider said: ${error.providerMessage ?? '(nothing)'}`
        : String(error);
    console.log(`  FAIL  ${label}: ${detail}`);
    return undefined;
  }
}

const json = (value: unknown) =>
  JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? `${v} kobo` : v));

const [command, reference] = process.argv.slice(2);

for (const name of skipped) console.log(`skipping ${name}`);
if (providers.length === 0) {
  console.error('No test keys found. Add them to .env first.');
  process.exit(1);
}

for (const provider of providers) {
  console.log(`\n${provider.name}`);

  if (command === 'verify' || command === 'refund') {
    if (!reference) {
      console.error(`usage: npm run live-check -- ${command} <reference>`);
      process.exit(1);
    }
    const charge = await step('verify', () => provider.verify(reference), json);
    if (command === 'refund' && charge?.status === 'succeeded') {
      const refund = await step(
        'refund NGN 500.00',
        () =>
          provider.refund({
            reference,
            providerTransactionId: charge.providerTransactionId,
            amountMinor: 50_000n,
            full: false,
          }),
        json,
      );
      if (refund) {
        await step('look the refund up', () => provider.getRefund(refund.providerRefundId), json);
      }
    }
    continue;
  }

  const ours = `owo_live_${randomUUID().replaceAll('-', '')}`;
  await step(
    'open a checkout for NGN 1,500.00',
    () =>
      provider.initialize({
        reference: ours,
        amountMinor: 150_000n,
        currency: 'NGN',
        customerEmail: 'customer@example.com',
      }),
    (result) => `${result.checkoutUrl}\n        reference: ${ours}`,
  );
  await step('verify it before anyone pays', () => provider.verify(ours), (charge) =>
    charge ? json(charge) : 'provider has no transaction yet (null)',
  );
  await step(
    'verify a reference that was never issued (expect null)',
    () => provider.verify(`owo_never_${randomUUID().replaceAll('-', '')}`),
    (charge) => (charge ? `UNEXPECTED ${json(charge)}` : 'null, as expected'),
  );
  await step(
    'look up a refund that does not exist (expect null)',
    () => provider.getRefund('999999999999'),
    (refund) => (refund ? `UNEXPECTED ${json(refund)}` : 'null, as expected'),
  );
}

console.log('\nTo finish: pay on a checkout page above with the provider\'s published test card,');
console.log('then run:  npm run live-check -- verify <reference>');
console.log('and:       npm run live-check -- refund <reference>');
