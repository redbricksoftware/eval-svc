/**
 * Jest `setupFiles` entry for the chaos tier — runs before any chaos spec module
 * is evaluated.
 *
 * DB_HOST/DB_PORT/DB_USER/DB_PASSWORD cannot be set here (the Postgres container
 * does not exist yet); the spec sets them in `beforeAll` and then LAZILY imports
 * `src/data-source.js`, which resolves them at module-eval time (memory: "Jest
 * db-name resolves at import time"). DB_NAME is pinned here instead, because it
 * is a SAFETY guard rather than a runtime value: a name that can never be the
 * developer's `kineticflux_eval` (nor the e2e tier's `kineticflux_eval_test_w<N>`)
 * means a mis-ordered import cannot point `dropDatabase()`/`runMigrations()` at
 * a real database. The spec additionally asserts the resolved port is the
 * container's, never 5432.
 *
 * Note the plain `=` assignments rather than `??=`: `.env` ships several of
 * these as PRESENT-BUT-EMPTY (`EVAL_INTERNAL_TOKEN=`), and dotenv's `config()`
 * inside data-source.ts would have loaded them by the time a `??=` ran — `??=`
 * does not fire on `''`. That exact trap is documented in test/e2e-global-setup.ts.
 */
export const CHAOS_DB_NAME = 'kineticflux_eval_chaos';
export const CHAOS_INTERNAL_TOKEN = 'chaos-eval-internal-token';

process.env.NODE_ENV = 'test';
process.env.DB_NAME = CHAOS_DB_NAME;
process.env.DB_READ_NAME = CHAOS_DB_NAME;
// 32-byte hex key — the settings seeder encrypts provider keys at bootstrap and
// throws without one.
process.env.EVAL_ENCRYPTION_KEY = '0'.repeat(64);
// InternalGuard fails closed when unset (every env, not just prod).
process.env.EVAL_INTERNAL_TOKEN = CHAOS_INTERNAL_TOKEN;
// Unlike the e2e tier, the chaos tier runs WITH the real BullMQ worker
// processors: RES-EVAL-1's crash was 10 independent ioredis connections
// (5 Queues + 5 Workers) with zero 'error' listeners, and 5 of those 10 only
// exist when the processors are registered. Disabling them would test half the
// blast radius.
process.env.EVAL_DISABLE_WORKERS = 'false';
// Namespace every BullMQ key so a chaos run can never touch the dev/e2e keyspace
// (the Redis it talks to is an ephemeral container anyway — belt and braces).
process.env.BULL_PREFIX = 'eval-svc-chaos';
// eval-svc's cron scheduler is irrelevant here and only adds noise/timers.
process.env.EVAL_CRON_ENABLED = 'false';
