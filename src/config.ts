import type { Providers } from './payments.ts';
import { createFlutterwave } from './providers/flutterwave.ts';
import { createPaystack } from './providers/paystack.ts';

/** A provider is switched on by giving it keys. Requests for one that is off get a 502. */
export function providersFromEnv(env: NodeJS.ProcessEnv = process.env): Providers {
  const providers: Providers = {};
  if (env.PAYSTACK_SECRET_KEY) {
    providers.paystack = createPaystack({ secretKey: env.PAYSTACK_SECRET_KEY });
  }
  if (env.FLUTTERWAVE_SECRET_KEY && env.FLUTTERWAVE_WEBHOOK_HASH) {
    providers.flutterwave = createFlutterwave({
      secretKey: env.FLUTTERWAVE_SECRET_KEY,
      webhookHash: env.FLUTTERWAVE_WEBHOOK_HASH,
      redirectUrl: env.CHECKOUT_REDIRECT_URL ?? `http://localhost:${env.PORT ?? 3000}/health`,
    });
  }
  return providers;
}
