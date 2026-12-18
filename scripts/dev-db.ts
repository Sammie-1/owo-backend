/**
 * `npm run db:dev` runs a real PostgreSQL for local development, with no
 * Docker and no system install. Data lives in .pgdata/ and survives restarts.
 * Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import EmbeddedPostgres from 'embedded-postgres';

const databaseDir = join(process.cwd(), '.pgdata');
const port = 5433;
const firstRun = !existsSync(databaseDir);

const postgres = new EmbeddedPostgres({
  databaseDir,
  port,
  user: 'postgres',
  // Local development only. Listens on localhost; never reuse this anywhere real.
  password: 'postgres',
  persistent: true,
  onLog: () => undefined,
});

if (firstRun) await postgres.initialise();
await postgres.start();
if (firstRun) await postgres.createDatabase('owo');

console.log(`PostgreSQL is running: postgres://postgres:postgres@localhost:${port}/owo`);

const stop = async () => {
  await postgres.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
