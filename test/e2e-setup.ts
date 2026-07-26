/**
 * e2e setup — runs before each e2e test file (jest `setupFiles`). Provides the
 * env invariants AppModule needs to boot in the test environment AND fails
 * closed if the test DB is not the dedicated test database.
 *
 * WHY THIS IS THE GUARD'S HOME: data-source.ts reads DB_NAME at import time
 * (memory "Jest db-name resolves at import time"), and `setupFiles` is the one
 * place guaranteed to run BEFORE any spec imports the DataSource. A per-file
 * `beforeAll` that sets DB_NAME is too late — the DataSource has already
 * resolved. So we hard-assert here; every e2e file is protected regardless of
 * whether it remembered its own guard.
 *
 * NEVER weaken the DB_NAME assertion to `??=`: a stray .env `DB_NAME=kineticflux_eval`
 * (the dev DB) would otherwise let a suite's `dropDatabase()` wipe dev data.
 *
 * - EVAL_ENCRYPTION_KEY: the startup settings seeder encrypts provider keys at
 *   bootstrap, so a 32-byte hex key must be present or boot throws.
 * - EVAL_INTERNAL_TOKEN: the InternalGuard fails closed when unset.
 * - EVAL_DISABLE_WORKERS: e2e must NOT boot real BullMQ worker processors (they
 *   open Redis connections, execute dangling jobs against the just-rebuilt DB,
 *   and leak handles that forced the old `forceExit`). Suites that need cell
 *   execution drive CellLoop/MockLLMDriver directly.
 *
 * PER-WORKER DBs (Step 3, parallel e2e): the assert above runs against the
 * BASE name the npm script exports (`kineticflux_eval_test`) — never weaken
 * it to accept a suffix, or a stray unsuffixed dev DB_NAME would pass. Only
 * AFTER that assert do we suffix DB_NAME (and DB_READ_NAME, which eval-svc
 * treats as an alias of DB_NAME — no real read replica, see data-source.ts)
 * with the Jest worker id, so each of the `maxWorkers` parallel workers in
 * test/jest-e2e.json gets its own DB (`kineticflux_eval_test_w<N>`,
 * provisioned by test/e2e-global-setup.ts) and suites in different workers
 * never race each other's dropDatabase/TRUNCATE. This file is a `setupFiles`
 * entry, so the suffix always lands before any spec's
 * `import ... from '../src/data-source.js'` resolves.
 */
export const EVAL_TEST_DB_BASE_NAME = 'kineticflux_eval_test';

/** True for the base test DB name or its `_w<N>` per-Jest-worker suffix. */
export function isEvalTestDbName(name: string | undefined): boolean {
  return (
    name === EVAL_TEST_DB_BASE_NAME ||
    /^kineticflux_eval_test_w\d+$/.test(name ?? '')
  );
}

if (process.env.DB_NAME !== EVAL_TEST_DB_BASE_NAME) {
  throw new Error(
    `e2e refused to start: DB_NAME='${process.env.DB_NAME ?? '<unset>'}' ` +
      `(expected '${EVAL_TEST_DB_BASE_NAME}'). Run via 'npm run test:e2e', which ` +
      `exports the test DB. data-source.ts resolves DB_NAME at import time, so ` +
      `setting it inside a spec's beforeAll is too late to be safe.`,
  );
}
if (
  process.env.DB_READ_NAME &&
  process.env.DB_READ_NAME !== EVAL_TEST_DB_BASE_NAME
) {
  throw new Error(
    `e2e refused to start: DB_READ_NAME='${process.env.DB_READ_NAME}' must be ` +
      `'${EVAL_TEST_DB_BASE_NAME}' if set.`,
  );
}

const jestWorkerId = process.env.JEST_WORKER_ID;
if (jestWorkerId) {
  process.env.DB_NAME = `${EVAL_TEST_DB_BASE_NAME}_w${jestWorkerId}`;
  process.env.DB_READ_NAME = process.env.DB_NAME;
  // Queue isolation to match: eval-queue.module.ts's buildBullRootConfig namespaces
  // every BullMQ key under `${BULL_PREFIX ?? 'eval-svc'}:`. Without a per-worker
  // suffix, e2e shares the 'eval-svc' prefix with a running dev eval-svc worker
  // (and with sibling Jest workers), so either can steal the other's jobs off the
  // same Redis instance. Suffixing here — same setupFiles guarantee as DB_NAME
  // above — ensures this is set before eval-queue.module.ts's ConfigService reads
  // it at Nest bootstrap.
  process.env.BULL_PREFIX = `eval-svc-test-w${jestWorkerId}`;
}

process.env.NODE_ENV ??= 'test';
process.env.EVAL_ENCRYPTION_KEY ??= '0'.repeat(64);
process.env.EVAL_INTERNAL_TOKEN ??= 'test-eval-internal-token';
process.env.EVAL_DISABLE_WORKERS ??= 'true';
