import { timingSafeEqual } from 'node:crypto';

import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { Db } from './db.ts';
import * as idempotency from './idempotency.ts';
import { getBalance, getTrialBalance } from './ledger.ts';
import { minorToJson } from './money.ts';
import {
  createPayment,
  findPayment,
  handleWebhook,
  toJson,
  WebhookAuthError,
  type Providers,
} from './payments.ts';
import { ProviderError } from './providers/types.ts';
import { createRefund, findRefund, RefundError, refundToJson } from './refunds.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** The request body exactly as received. Webhook signatures cover these bytes. */
    rawBody?: Buffer;
  }
}

export interface AppOptions {
  db: Db;
  providers: Providers;
  /** Bearer token the merchant's own backend sends on every API call. */
  apiKey: string;
  logger?: boolean;
}

const CreatePayment = z
  .object({
    provider: z.enum(['paystack', 'flutterwave']),
    /** Minor units (kobo). 150000 is NGN 1,500.00. */
    amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    currency: z.literal('NGN'),
    customerEmail: z.email().max(254),
  })
  .strict();

const CreateRefund = z
  .object({
    /** Minor units (kobo). Leave out to refund everything still refundable. */
    amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();

const REFUND_ERROR_STATUS: Record<RefundError['code'], number> = {
  payment_not_found: 404,
  payment_not_refundable: 409,
  amount_exceeds_refundable: 422,
  amount_not_supported_by_provider: 422,
  provider_not_configured: 502,
};

const Uuid = z.uuid();
const ProviderParam = z.enum(['paystack', 'flutterwave']);

export function buildApp(options: AppOptions): FastifyInstance {
  const { db, providers } = options;
  const deps = { db, providers };
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 256 * 1024 });

  // Keep the raw bytes: a signature computed over re-serialised JSON would not match.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    const raw = body as Buffer;
    request.rawBody = raw;
    try {
      done(null, raw.length ? JSON.parse(raw.toString('utf8')) : {});
    } catch {
      const error = new Error('request body is not valid JSON') as Error & { statusCode: number };
      error.statusCode = 400;
      done(error);
    }
  });

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0] ?? '';
    // Webhooks are authenticated by the provider's signature instead.
    if (path === '/health' || path.startsWith('/webhooks/')) return;
    if (!hasValidKey(request.headers.authorization, options.apiKey)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  });

  app.get('/health', async () => {
    await db.query('SELECT 1');
    return { status: 'ok' };
  });

  app.post('/payments', async (request, reply) => {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 1 || key.length > 255) {
      return reply.code(400).send({ error: 'idempotency_key_required' });
    }
    const parsed = CreatePayment.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: z.treeifyError(parsed.error) });
    }
    const input = parsed.data;

    const started = await idempotency.begin(db, key, idempotency.hashRequest(input));
    if (started.kind === 'replay') {
      return reply.code(started.code).header('idempotent-replay', 'true').send(started.body);
    }
    if (started.kind === 'in_progress') {
      return reply.code(409).send({ error: 'request_in_progress' });
    }
    if (started.kind === 'mismatch') {
      return reply.code(422).send({ error: 'idempotency_key_reused_with_different_request' });
    }

    try {
      const payment = await createPayment(deps, {
        provider: input.provider,
        amountMinor: BigInt(input.amount),
        currency: input.currency,
        customerEmail: input.customerEmail,
      });
      const body = toJson(payment);
      await idempotency.finish(db, key, 201, body);
      return reply.code(201).send(body);
    } catch (error) {
      // Nothing usable was produced, so let the client retry with the same key.
      await idempotency.release(db, key);
      if (error instanceof ProviderError) {
        request.log.error({ err: error }, 'provider initialize failed');
        return reply.code(502).send({ error: 'provider_unavailable' });
      }
      throw error;
    }
  });

  app.get('/payments/:id', async (request, reply) => {
    const id = Uuid.safeParse((request.params as { id?: unknown }).id);
    if (!id.success) return reply.code(404).send({ error: 'not_found' });
    const payment = await findPayment(db, id.data);
    if (!payment) return reply.code(404).send({ error: 'not_found' });
    return toJson(payment);
  });

  app.post('/payments/:id/refunds', async (request, reply) => {
    const id = Uuid.safeParse((request.params as { id?: unknown }).id);
    if (!id.success) return reply.code(404).send({ error: 'payment_not_found' });
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 1 || key.length > 255) {
      return reply.code(400).send({ error: 'idempotency_key_required' });
    }
    const parsed = CreateRefund.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: z.treeifyError(parsed.error) });
    }

    const hash = idempotency.hashRequest({ refund: id.data, amount: parsed.data.amount ?? null });
    const started = await idempotency.begin(db, key, hash);
    if (started.kind === 'replay') {
      return reply.code(started.code).header('idempotent-replay', 'true').send(started.body);
    }
    if (started.kind === 'in_progress') {
      return reply.code(409).send({ error: 'request_in_progress' });
    }
    if (started.kind === 'mismatch') {
      return reply.code(422).send({ error: 'idempotency_key_reused_with_different_request' });
    }

    try {
      const amount = parsed.data.amount === undefined ? null : BigInt(parsed.data.amount);
      const refund = await createRefund(deps, id.data, amount);
      const body = refundToJson(refund);
      // 201: done or accepted. 422: the provider said no. 202: outcome unknown,
      // amount held; the key keeps answering this so a retry cannot refund twice.
      const code = refund.status === 'failed' ? 422 : refund.status === 'unknown' ? 202 : 201;
      await idempotency.finish(db, key, code, body);
      return reply.code(code).send(body);
    } catch (error) {
      // Thrown before any provider call: nothing was reserved, so a retry is safe.
      await idempotency.release(db, key);
      if (error instanceof RefundError) {
        return reply.code(REFUND_ERROR_STATUS[error.code]).send({ error: error.code });
      }
      throw error;
    }
  });

  app.get('/refunds/:id', async (request, reply) => {
    const id = Uuid.safeParse((request.params as { id?: unknown }).id);
    if (!id.success) return reply.code(404).send({ error: 'not_found' });
    const refund = await findRefund(db, id.data);
    if (!refund) return reply.code(404).send({ error: 'not_found' });
    return refundToJson(refund);
  });

  app.post('/webhooks/:provider', async (request, reply) => {
    const provider = ProviderParam.safeParse((request.params as { provider?: unknown }).provider);
    if (!provider.success) return reply.code(404).send({ error: 'not_found' });
    try {
      const outcome = await handleWebhook(
        deps,
        provider.data,
        request.rawBody ?? Buffer.alloc(0),
        request.headers,
        request.body,
      );
      // A charge the provider still calls pending: ask for the event again later.
      if (outcome === 'still_pending') return reply.code(503).send({ outcome });
      return reply.code(200).send({ outcome });
    } catch (error) {
      if (error instanceof WebhookAuthError) {
        return reply.code(401).send({ error: 'invalid_signature' });
      }
      // Any other failure answers 5xx, so the provider delivers the event again.
      throw error;
    }
  });

  app.get('/accounts/:code/balance', async (request, reply) => {
    const code = String((request.params as { code?: unknown }).code ?? '');
    const balance = await getBalance(db, code);
    if (!balance) return reply.code(404).send({ error: 'not_found' });
    return {
      account: balance.code,
      type: balance.type,
      currency: balance.currency,
      debits: minorToJson(balance.debitsMinor),
      credits: minorToJson(balance.creditsMinor),
      balance: minorToJson(balance.balanceMinor),
    };
  });

  app.get('/ledger/trial-balance', async () => {
    const trial = await getTrialBalance(db);
    return {
      debits: minorToJson(trial.debitsMinor),
      credits: minorToJson(trial.creditsMinor),
      balanced: trial.balanced,
    };
  });

  return app;
}

function hasValidKey(authorization: string | undefined, apiKey: string): boolean {
  if (!authorization?.startsWith('Bearer ')) return false;
  const given = Buffer.from(authorization.slice('Bearer '.length), 'utf8');
  const expected = Buffer.from(apiKey, 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
