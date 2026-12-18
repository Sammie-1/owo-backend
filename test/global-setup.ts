import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import EmbeddedPostgres from 'embedded-postgres';
import type { TestProject } from 'vitest/node';

import { createPool } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

/**
 * The tests run against a real PostgreSQL, started here for the run and thrown
 * away afterwards. The guarantees under test (unique keys, row locks, the
 * balance trigger) live in the database, so a mock would prove nothing.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const databaseDir = await mkdtemp(join(tmpdir(), 'owo-test-pg-'));
  // mkdtemp reserves the name; initdb wants to create the directory itself.
  await rm(databaseDir, { recursive: true, force: true });
  const port = await freePort();

  const postgres = new EmbeddedPostgres({
    databaseDir,
    port,
    user: 'postgres',
    password: 'postgres',
    persistent: false,
    onLog: () => undefined,
    onError: () => undefined,
  });
  await postgres.initialise();
  await postgres.start();
  await postgres.createDatabase('owo_test');

  const url = `postgres://postgres:postgres@localhost:${port}/owo_test`;
  const db = createPool(url);
  await migrate(db);
  await db.end();

  project.provide('databaseUrl', url);

  return async () => {
    await postgres.stop();
    await rm(databaseDir, { recursive: true, force: true }).catch(() => undefined);
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}
