import type { Providers } from './payments.ts';
import { createPaystack } from './providers/paystack.ts';

/** A provider is switched on by giving it keys. Requests for one that is off get a 502. */
export function providersFromEnv(env: NodeJS.ProcessEnv = process.env): Providers {
  const providers: Providers = {};
  if (env.PAYSTACK_SECRET_KEY) {
    providers.paystack = createPaystack({ secretKey: env.PAYSTACK_SECRET_KEY });
  }
  return providers;
}
