import { pathToFileURL } from 'node:url';

import { createPool, type Db } from './db.ts';
import { EXPIRED_UNPAID, settleCharge, type Deps, type PaymentRow } from './payments.ts';
import { findOpenRefunds, refreshRefund } from './refunds.ts';

/**
 * Reconciliation: the answer to "what if the webhook never arrives?"
 *
 * Webhooks get lost. The provider's retries run out, a deploy drops a request,
 * a firewall rule changes. Without a sweep, a customer who paid stays `pending`
 * forever. This job asks the provider directly about every payment that has
 * been pending for a while and applies the answer through the same settlement
 * code the webhook uses, so a payment settled by both is still posted once.
 */
export interface ReconcileOptions {
  /** Leave payments younger than this alone; the webhook is probably on its way. */
  minAgeSeconds?: number;
  /** A payment the provider has no charge for is marked expired after this long. */
  expireAfterSeconds?: number;
  /** Most payments to look at in one sweep. The oldest go first. */
  limit?: number;
}

export interface ReconcileResult {
  /** False when another sweep held the lock and this one did nothing. */
  ran: boolean;
  checked: number;
  settled: number;
  failed: number;
  expired: number;
  stillPending: number;
  /** Open refunds the provider was asked about, and how many it has now finished. */
  refundsChecked: number;
  refundsClosed: number;
  /** Payments or refunds whose provider could not be asked. They are retried next sweep. */
  errors: number;
}

// Arbitrary constant naming this job's PostgreSQL advisory lock.
const SWEEP_LOCK = 7_301_001;

export async function reconcilePending(
  deps: Deps,
  options: ReconcileOptions = {},
): Promise<ReconcileResult> {
  const minAge = options.minAgeSeconds ?? 120;
  const expireAfter = options.expireAfterSeconds ?? 24 * 60 * 60;
  const limit = options.limit ?? 200;
  const result: ReconcileResult = {
    ran: false,
    checked: 0,
    settled: 0,
    failed: 0,
    expired: 0,
    stillPending: 0,
    refundsChecked: 0,
    refundsClosed: 0,
    errors: 0,
  };

  // One sweep at a time across every instance. Two would be harmless, since
  // settlement is idempotent, but they would double the calls to the provider.
  const lock = await deps.db.connect();
  try {
    const got = await lock.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [
      SWEEP_LOCK,
    ]);
    if (!got.rows[0]?.locked) return result;
    result.ran = true;

    const due = await deps.db.query<PaymentRow & { age_seconds: number }>(
      `SELECT *, extract(epoch FROM now() - created_at)::float8 AS age_seconds
       FROM payments
       WHERE status = 'pending' AND created_at <= now() - make_interval(secs => $1)
       ORDER BY created_at
       LIMIT $2`,
      [minAge, limit],
    );

    for (const payment of due.rows) {
      result.checked += 1;
      try {
        const outcome = await reconcileOne(deps, payment, payment.age_seconds >= expireAfter);
        result[outcome] += 1;
      } catch {
        // One unreachable provider must not stop the rest of the sweep.
        result.errors += 1;
      }
    }

    // Refunds the provider accepted but had not finished when last asked.
    for (const refund of await findOpenRefunds(deps.db, minAge, limit)) {
      result.refundsChecked += 1;
      try {
        const outcome = await refreshRefund(deps, refund);
        if (outcome !== 'pending') result.refundsClosed += 1;
      } catch {
        result.errors += 1;
      }
    }
    return result;
  } finally {
    await lock.query('SELECT pg_advisory_unlock($1)', [SWEEP_LOCK]).catch(() => undefined);
    lock.release();
  }
}

async function reconcileOne(
  deps: Deps,
  payment: PaymentRow,
  pastExpiry: boolean,
): Promise<'settled' | 'failed' | 'expired' | 'stillPending'> {
  const provider = deps.providers[payment.provider];
  if (!provider) throw new Error(`provider ${payment.provider} is not configured`);

  const charge = await provider.verify(payment.reference);

  if (charge && charge.status !== 'pending') {
    const outcome = await settleCharge(deps.db, payment.id, provider.name, charge);
    // `already_final`: a webhook settled it while we were asking. Nothing to do.
    return outcome === 'failed' ? 'failed' : 'settled';
  }

  // The provider knows of no charge, and the customer has had long enough.
  // A charge the provider still calls pending is left alone, however old.
  if (!charge && pastExpiry) {
    const expired = await deps.db.query(
      `UPDATE payments SET status = 'failed', failure_reason = $2, updated_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [payment.id, EXPIRED_UNPAID],
    );
    if (expired.rowCount === 1) return 'expired';
  }
  return 'stillPending';
}

/** Runs a sweep on a timer. Returns a function that stops it. */
export function startReconciler(
  deps: Deps,
  intervalSeconds: number,
  onResult: (result: ReconcileResult) => void,
  onError: (error: unknown) => void,
  options: ReconcileOptions = {},
): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    reconcilePending(deps, options)
      .then(onResult, onError)
      .finally(() => {
        running = false;
      });
  }, intervalSeconds * 1000);
  timer.unref();
  return () => clearInterval(timer);
}

// `npm run reconcile`: one sweep, for cron or a manual run.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { providersFromEnv } = await import('./config.ts');
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
  }
  const db: Db = createPool(url);
  try {
    console.log(JSON.stringify(await reconcilePending({ db, providers: providersFromEnv() })));
  } finally {
    await db.end();
  }
}
