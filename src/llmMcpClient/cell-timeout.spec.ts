/**
 * eval-svc-8 — EVAL_CELL_TIMEOUT_MS env constant tests.
 *
 * The constant is evaluated at module-load time (IIFE), so we need a fresh
 * module import per test. Jest module registry isolation is the standard
 * approach for this pattern.
 */
describe('EVAL_CELL_TIMEOUT_MS (eval-svc-8)', () => {
  const origEnv = process.env.EVAL_CELL_TIMEOUT_MS;

  afterAll(() => {
    if (origEnv === undefined) delete process.env.EVAL_CELL_TIMEOUT_MS;
    else process.env.EVAL_CELL_TIMEOUT_MS = origEnv;
  });

  it('defaults to 60 000 when EVAL_CELL_TIMEOUT_MS is not set', async () => {
    delete process.env.EVAL_CELL_TIMEOUT_MS;
    jest.resetModules();
    const { EVAL_CELL_TIMEOUT_MS } = await import('./cell-timeout.js');
    expect(EVAL_CELL_TIMEOUT_MS).toBe(60_000);
  });

  it('uses the numeric value from EVAL_CELL_TIMEOUT_MS when set', async () => {
    process.env.EVAL_CELL_TIMEOUT_MS = '120000';
    jest.resetModules();
    const { EVAL_CELL_TIMEOUT_MS } = await import('./cell-timeout.js');
    expect(EVAL_CELL_TIMEOUT_MS).toBe(120_000);
  });

  it('falls back to 60 000 for a non-numeric value', async () => {
    process.env.EVAL_CELL_TIMEOUT_MS = 'oops';
    jest.resetModules();
    const { EVAL_CELL_TIMEOUT_MS } = await import('./cell-timeout.js');
    expect(EVAL_CELL_TIMEOUT_MS).toBe(60_000);
  });

  it('falls back to 60 000 for a zero or negative value', async () => {
    process.env.EVAL_CELL_TIMEOUT_MS = '0';
    jest.resetModules();
    const { EVAL_CELL_TIMEOUT_MS } = await import('./cell-timeout.js');
    expect(EVAL_CELL_TIMEOUT_MS).toBe(60_000);
  });
});
