import { buildApp } from './app.ts';
import { createPool } from './db.ts';
import { migrate } from './migrate.ts';
import type { Providers } from './payments.ts';
import { createFlutterwave } from './providers/flutterwave.ts';
import { createPaystack } from './providers/paystack.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is not set. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}

const port = Number(process.env.PORT ?? 3000);
const db = createPool(required('DATABASE_URL'));
const apiKey = required('API_KEY');

// A provider is switched on by giving it keys. Requests for one that is off get a 502.
const providers: Providers = {};
if (process.env.PAYSTACK_SECRET_KEY) {
  providers.paystack = createPaystack({ secretKey: process.env.PAYSTACK_SECRET_KEY });
}
if (process.env.FLUTTERWAVE_SECRET_KEY && process.env.FLUTTERWAVE_WEBHOOK_HASH) {
  providers.flutterwave = createFlutterwave({
    secretKey: process.env.FLUTTERWAVE_SECRET_KEY,
    webhookHash: process.env.FLUTTERWAVE_WEBHOOK_HASH,
    redirectUrl: process.env.CHECKOUT_REDIRECT_URL ?? `http://localhost:${port}/health`,
  });
}

await migrate(db);
const app = buildApp({ db, providers, apiKey, logger: true });
await app.listen({ port, host: '0.0.0.0' });
app.log.info({ providers: Object.keys(providers) }, 'owo is listening');
