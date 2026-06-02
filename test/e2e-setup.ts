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
 */
if (process.env.DB_NAME !== 'kineticflux_eval_test') {
  throw new Error(
    `e2e refused to start: DB_NAME='${process.env.DB_NAME ?? '<unset>'}' ` +
      `(expected 'kineticflux_eval_test'). Run via 'npm run test:e2e', which ` +
      `exports the test DB. data-source.ts resolves DB_NAME at import time, so ` +
      `setting it inside a spec's beforeAll is too late to be safe.`,
  );
}
if (
  process.env.DB_READ_NAME &&
  process.env.DB_READ_NAME !== 'kineticflux_eval_test'
) {
  throw new Error(
    `e2e refused to start: DB_READ_NAME='${process.env.DB_READ_NAME}' must be ` +
      `'kineticflux_eval_test' if set.`,
  );
}

process.env.NODE_ENV ??= 'test';
process.env.EVAL_ENCRYPTION_KEY ??= '0'.repeat(64);
process.env.EVAL_INTERNAL_TOKEN ??= 'test-eval-internal-token';
process.env.EVAL_DISABLE_WORKERS ??= 'true';
