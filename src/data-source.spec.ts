import { positiveIntEnv, evalDataSource } from './data-source.js';

describe('positiveIntEnv (RES-EVAL-3)', () => {
  const KEY = 'POSITIVE_INT_ENV_TEST_VAR';
  const ORIGINAL = process.env[KEY];

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env[KEY];
    else process.env[KEY] = ORIGINAL;
  });

  it('returns the fallback when the env var is unset', () => {
    delete process.env[KEY];
    expect(positiveIntEnv(KEY, 30_000)).toBe(30_000);
  });

  it('parses a valid positive integer from the env var', () => {
    process.env[KEY] = '45000';
    expect(positiveIntEnv(KEY, 30_000)).toBe(45000);
  });

  it('falls back on a non-numeric value', () => {
    process.env[KEY] = 'not-a-number';
    expect(positiveIntEnv(KEY, 30_000)).toBe(30_000);
  });

  it('falls back on zero or negative values', () => {
    process.env[KEY] = '0';
    expect(positiveIntEnv(KEY, 30_000)).toBe(30_000);
    process.env[KEY] = '-500';
    expect(positiveIntEnv(KEY, 30_000)).toBe(30_000);
  });

  it('falls back on an empty string', () => {
    process.env[KEY] = '';
    expect(positiveIntEnv(KEY, 30_000)).toBe(30_000);
  });
});

describe('evalDataSource statement/connect timeouts (RES-EVAL-3)', () => {
  // These env vars aren't set in the test environment, so this pins the
  // DEFAULT wiring actually reaches the DataSource's `extra` — a wedged query
  // had no eval-svc-side cutoff before this, relying entirely on svc's proxy
  // timeout as the only backstop.
  it('wires statement_timeout and connectionTimeoutMillis into extra with sane defaults', () => {
    const extra = evalDataSource.options.extra as Record<string, unknown>;
    expect(extra.statement_timeout).toBe(30_000);
    expect(extra.connectionTimeoutMillis).toBe(10_000);
  });
});
