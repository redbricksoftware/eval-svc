/**
 * e2e setup — runs before each e2e test file (jest `setupFiles`). Provides the
 * env invariants AppModule needs to boot in the test environment:
 *
 * - EVAL_ENCRYPTION_KEY: the startup settings seeder encrypts provider keys at
 *   bootstrap (Task E1), so a 32-byte hex key must be present or boot throws.
 * - EVAL_INTERNAL_TOKEN: the InternalGuard fails closed when unset (Task E3).
 *
 * These run at module-load (before the DataSource resolves its DB name), which
 * matters because data-source.ts reads env at import time (memory "Jest db-name
 * resolves at import time"). The npm `test:e2e` script already exports
 * NODE_ENV/DB_NAME/DB_READ_NAME; this fills the remaining boot invariants with
 * test-only values.
 */
process.env.NODE_ENV ??= 'test';
process.env.EVAL_ENCRYPTION_KEY ??= '0'.repeat(64);
process.env.EVAL_INTERNAL_TOKEN ??= 'test-eval-internal-token';
