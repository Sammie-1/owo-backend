import { buildApp } from './app.ts';
import { providersFromEnv } from './config.ts';
import { createPool } from './db.ts';
import { migrate } from './migrate.ts';
import { startReconciler } from './reconcile.ts';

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
const providers = providersFromEnv();

await migrate(db);
const app = buildApp({ db, providers, apiKey, logger: true });
await app.listen({ port, host: '0.0.0.0' });
app.log.info({ providers: Object.keys(providers) }, 'owo is listening');

// Sweep for payments whose webhook never arrived. 0 turns the timer off,
// for deployments that run `npm run reconcile` from cron instead.
const interval = Number(process.env.RECONCILE_INTERVAL_SECONDS ?? 60);
if (interval > 0) {
  startReconciler(
    { db, providers },
    interval,
    (result) => {
      if (result.checked > 0) app.log.info({ reconcile: result }, 'reconciliation sweep');
    },
    (error) => app.log.error({ err: error }, 'reconciliation sweep failed'),
  );
}
