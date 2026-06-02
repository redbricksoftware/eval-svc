import { effectiveSignal, isTimeoutAbort } from './timeout.js';

describe('effectiveSignal', () => {
  it('returns a live signal when only a caller signal is given', () => {
    const ac = new AbortController();
    const sig = effectiveSignal({ abortSignal: ac.signal });
    expect(sig).toBe(ac.signal);
    expect(sig.aborted).toBe(false);
    ac.abort();
    expect(sig.aborted).toBe(true);
  });

  it('aborts after the timeout when only timeoutMs is given', async () => {
    const sig = effectiveSignal({ timeoutMs: 5 });
    expect(sig.aborted).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(sig.aborted).toBe(true);
    expect(isTimeoutAbort(sig.reason)).toBe(true);
  });

  it('composes caller signal + timeout (caller abort wins immediately)', () => {
    const ac = new AbortController();
    const sig = effectiveSignal({ abortSignal: ac.signal, timeoutMs: 10_000 });
    expect(sig.aborted).toBe(false);
    ac.abort(new Error('caller cancelled'));
    expect(sig.aborted).toBe(true);
    expect(isTimeoutAbort(sig.reason)).toBe(false);
  });

  it('returns a non-aborting signal when neither input is given', () => {
    const sig = effectiveSignal({});
    expect(sig.aborted).toBe(false);
  });
});

describe('isTimeoutAbort', () => {
  it('recognizes a TimeoutError DOMException', () => {
    const err = new DOMException('timed out', 'TimeoutError');
    expect(isTimeoutAbort(err)).toBe(true);
  });

  it('recognizes a TimeoutError wrapped as cause', () => {
    const err = Object.assign(new Error('aborted'), {
      cause: new DOMException('timed out', 'TimeoutError'),
    });
    expect(isTimeoutAbort(err)).toBe(true);
  });

  it('returns false for a plain AbortError', () => {
    const err = new DOMException('aborted', 'AbortError');
    expect(isTimeoutAbort(err)).toBe(false);
  });
});
