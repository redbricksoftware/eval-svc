import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'dotenv';
import { Client } from 'pg';

const WORKER_COUNT = 4;

/**
 * Reads `.env` into a plain object WITHOUT touching `process.env`. `globalSetup`
 * runs once in the main Jest process, before any worker forks — Node child
 * processes inherit the parent's `process.env` at fork time, so calling
 * dotenv's `config()` here (which mutates `process.env`) would leak `.env`'s
 * values into every worker BEFORE `test/e2e-setup.ts` (a per-worker
 * `setupFiles` entry) gets a chance to set its own test defaults via `??=`.
 * That bit us for real: `.env` has `EVAL_INTERNAL_TOKEN=` (present but empty),
 * so `config()` here set `process.env.EVAL_INTERNAL_TOKEN = ''` in the parent;
 * every forked worker inherited that non-nullish empty string, and
 * e2e-setup.ts's `??= 'test-eval-internal-token'` never fired (`??=` only
 * assigns on `null`/`undefined`, not `''`) — every e2e request 401'd with
 * "EVAL_INTERNAL_TOKEN is not configured".
 */
function readEnvFile(): Record<string, string> {
  return existsSync('.env') ? parse(readFileSync('.env')) : {};
}

/**
 * Jest `globalSetup` — runs ONCE in the main Jest process, before any worker
 * spawns and before `test/e2e-setup.ts` runs. Provisions one dedicated DB per
 * e2e worker (`kineticflux_eval_test_w1`..`_w{WORKER_COUNT}`, matching
 * `test/jest-e2e.json`'s `maxWorkers`) so parallel workers never race each
 * other's dropDatabase/TRUNCATE.
 *
 * Connects to the admin `postgres` DB using the same env conventions as
 * `src/data-source.ts` (DB_HOST/DB_PORT/DB_USER/DB_PASSWORD) — real env vars
 * win, `.env` is only a fallback (see `readEnvFile` for why we don't load it
 * via `process.env`).
 *
 * `DROP DATABASE ... WITH (FORCE)` terminates any connections left open by a
 * prior crashed/interrupted run instead of hanging on "database is being
 * accessed by other users". `resetTestDb()` (test/bootstrap-test-app.ts) then
 * handles each worker's first-suite drop+migrate against its fresh empty DB;
 * later suites in the same worker hit the truncate fast-path.
 */
export default async function globalSetup(): Promise<void> {
  const fileEnv = readEnvFile();
  const client = new Client({
    host: process.env.DB_HOST ?? fileEnv.DB_HOST ?? 'localhost',
    port: Number(process.env.DB_PORT ?? fileEnv.DB_PORT ?? 5432),
    user: process.env.DB_USER ?? fileEnv.DB_USER ?? 'postgres',
    password: process.env.DB_PASSWORD ?? fileEnv.DB_PASSWORD ?? '',
    database: 'postgres',
  });
  await client.connect();
  try {
    for (let w = 1; w <= WORKER_COUNT; w++) {
      const dbName = `kineticflux_eval_test_w${w}`;
      await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await client.query(`CREATE DATABASE "${dbName}"`);
    }
  } finally {
    await client.end();
  }
}
