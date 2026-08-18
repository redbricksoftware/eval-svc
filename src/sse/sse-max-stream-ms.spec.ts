/**
 * RW-POLISH-eval-1 — SSE_MAX_STREAM_MS env constant tests.
 *
 * The constant is evaluated at module-load time (IIFE), so we need a fresh
 * module import per test. Jest module registry isolation is the standard
 * approach for this pattern (see cell-timeout.spec.ts).
 */
describe('SSE_MAX_STREAM_MS (RW-POLISH-eval-1)', () => {
  const origEnv = process.env.SSE_MAX_STREAM_MS;

  afterAll(() => {
    if (origEnv === undefined) delete process.env.SSE_MAX_STREAM_MS;
    else process.env.SSE_MAX_STREAM_MS = origEnv;
  });

  it('defaults to 1_800_000 (30 min) when SSE_MAX_STREAM_MS is not set', async () => {
    delete process.env.SSE_MAX_STREAM_MS;
    jest.resetModules();
    const { SSE_MAX_STREAM_MS } = await import('./sse-max-stream-ms.js');
    expect(SSE_MAX_STREAM_MS).toBe(1_800_000);
  });

  it('uses the numeric value from SSE_MAX_STREAM_MS when set', async () => {
    process.env.SSE_MAX_STREAM_MS = '60000';
    jest.resetModules();
    const { SSE_MAX_STREAM_MS } = await import('./sse-max-stream-ms.js');
    expect(SSE_MAX_STREAM_MS).toBe(60_000);
  });

  it('falls back to 1_800_000 for a non-numeric value', async () => {
    process.env.SSE_MAX_STREAM_MS = 'oops';
    jest.resetModules();
    const { SSE_MAX_STREAM_MS } = await import('./sse-max-stream-ms.js');
    expect(SSE_MAX_STREAM_MS).toBe(1_800_000);
  });

  it('falls back to 1_800_000 for a zero or negative value', async () => {
    process.env.SSE_MAX_STREAM_MS = '-5';
    jest.resetModules();
    const { SSE_MAX_STREAM_MS } = await import('./sse-max-stream-ms.js');
    expect(SSE_MAX_STREAM_MS).toBe(1_800_000);
  });
});
