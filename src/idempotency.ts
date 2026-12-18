import { createHash } from 'node:crypto';

import type { Db } from './db.ts';

/**
 * Idempotency keys make "create a payment" safe to retry. A client that times
 * out cannot know whether the first request landed, so it sends the same key
 * again and gets the first answer back instead of a second charge.
 *
 * The primary key on `idempotency_keys.key` is what decides a race: of any
 * number of simultaneous requests with one key, exactly one INSERT wins.
 */
export type Begin =
  /** First time this key is seen. The caller owns it and must finish or release it. */
  | { kind: 'started' }
  /** The original request finished. Send its stored response again. */
  | { kind: 'replay'; code: number; body: unknown }
  /** The original request is still running. */
  | { kind: 'in_progress' }
  /** The key was used before with a different request. */
  | { kind: 'mismatch' };

export function hashRequest(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export async function begin(db: Db, key: string, requestHash: string): Promise<Begin> {
  const inserted = await db.query(
    `INSERT INTO idempotency_keys (key, request_hash) VALUES ($1, $2)
     ON CONFLICT (key) DO NOTHING`,
    [key, requestHash],
  );
  if (inserted.rowCount === 1) return { kind: 'started' };

  const existing = await db.query<{
    request_hash: string;
    state: 'in_progress' | 'done';
    response_code: number | null;
    response_body: unknown;
  }>(
    'SELECT request_hash, state, response_code, response_body FROM idempotency_keys WHERE key = $1',
    [key],
  );
  const row = existing.rows[0];
  // Released between our INSERT and SELECT: the caller may simply try again.
  if (!row) return { kind: 'in_progress' };
  if (row.request_hash !== requestHash) return { kind: 'mismatch' };
  if (row.state === 'done' && row.response_code !== null) {
    return { kind: 'replay', code: row.response_code, body: row.response_body };
  }
  return { kind: 'in_progress' };
}

/** Stores the response so every later request with this key gets the same one. */
export async function finish(db: Db, key: string, code: number, body: unknown): Promise<void> {
  await db.query(
    `UPDATE idempotency_keys SET state = 'done', response_code = $2, response_body = $3
     WHERE key = $1`,
    [key, code, JSON.stringify(body)],
  );
}

/**
 * Gives the key up after a failure that produced nothing worth replaying
 * (the provider was unreachable), so the client can retry with the same key.
 */
export async function release(db: Db, key: string): Promise<void> {
  await db.query(`DELETE FROM idempotency_keys WHERE key = $1 AND state = 'in_progress'`, [key]);
}
