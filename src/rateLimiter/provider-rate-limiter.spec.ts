import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { ProviderRateLimiter } from './provider-rate-limiter.js';

describe('ProviderRateLimiter', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('is a no-op (never waits) for a provider with no configured limit (Ollama)', async () => {
    const limiter = new ProviderRateLimiter();
    const start = Date.now();
    for (let i = 0; i < 1000; i++) {
      await limiter.acquire(EvalProviderENUM.OLLAMA);
    }
    expect(Date.now() - start).toBe(0);
  });

  it('allows up to the configured max within the window without waiting', async () => {
    const limiter = new ProviderRateLimiter();
    const start = Date.now();
    for (let i = 0; i < 50; i++) {
      await limiter.acquire(EvalProviderENUM.ANTHROPIC);
    }
    expect(Date.now() - start).toBe(0);
  });

  it('EVALSVC-PERF-001: a call that would exceed the per-provider cap waits for a slot to free up', async () => {
    const limiter = new ProviderRateLimiter();
    // Fill the 50/min Anthropic budget.
    for (let i = 0; i < 50; i++) {
      await limiter.acquire(EvalProviderENUM.ANTHROPIC);
    }

    let resolved = false;
    const acquirePromise = limiter
      .acquire(EvalProviderENUM.ANTHROPIC)
      .then(() => {
        resolved = true;
      });

    // Not yet — the 51st call must wait for the window to advance.
    await Promise.resolve();
    expect(resolved).toBe(false);

    // Advance past the 60s window so the earliest reservation expires.
    await jest.advanceTimersByTimeAsync(60_001);
    await acquirePromise;
    expect(resolved).toBe(true);
  });

  it('EVALSVC-PERF-001: two independent providers do not share a budget', async () => {
    const limiter = new ProviderRateLimiter();
    for (let i = 0; i < 50; i++) {
      await limiter.acquire(EvalProviderENUM.ANTHROPIC);
    }

    // Filling Anthropic's budget must not affect Gemini's (60/min) budget —
    // proves the windows are keyed per-provider, not global.
    const start = Date.now();
    await limiter.acquire(EvalProviderENUM.GEMINI);
    expect(Date.now() - start).toBe(0);
  });

  it('EVALSVC-PERF-001: model-call and judge-call sites consuming the SAME instance share one budget', async () => {
    // Simulates eval-cell.worker.ts's model-under-test acquire() and
    // judge.service.ts's judge acquire() both drawing from one
    // ProviderRateLimiter DI singleton (wired via ProviderRateLimiterModule).
    // Pre-fix, only the BullMQ per-queue job-start limiter existed — judge
    // calls were an entirely separate, unthrottled stream against the same
    // provider, so real request volume could reach ~2x the configured cap.
    const limiter = new ProviderRateLimiter();

    // 30 "model calls" + 20 "judge calls" against the same provider, sharing
    // one 50-slot budget.
    for (let i = 0; i < 30; i++) {
      await limiter.acquire(EvalProviderENUM.ANTHROPIC); // model call
    }
    for (let i = 0; i < 20; i++) {
      await limiter.acquire(EvalProviderENUM.ANTHROPIC); // judge call
    }
    // The 51st call (from either call site) must now wait.
    let resolved = false;
    void limiter.acquire(EvalProviderENUM.ANTHROPIC).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
  });
});
