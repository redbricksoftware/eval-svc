import { Injectable } from '@nestjs/common';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';

interface ProviderLimit {
  max: number;
  durationMs: number;
}

// Spec §10 per-provider request caps. Ollama is a local service — unlimited
// (absent from this map; acquire() is then a no-op for it).
const LIMITS: Partial<Record<EvalProviderENUM, ProviderLimit>> = {
  [EvalProviderENUM.ANTHROPIC]: { max: 50, durationMs: 60_000 },
  [EvalProviderENUM.OPENAI]: { max: 50, durationMs: 60_000 },
  [EvalProviderENUM.GEMINI]: { max: 60, durationMs: 60_000 },
};

/**
 * EVALSVC-PERF-001: shared per-provider request throttle, consumed by BOTH
 * the cell worker's model-under-test `driver.invoke()` call
 * (eval-cell.worker.ts) and JudgeService's `driver.invoke()` call
 * (judge.service.ts).
 *
 * Before this, the BullMQ per-queue `limiter` option (the @Processor decorator
 * in eval-cell.worker.ts) only throttled the job-START rate for
 * model-under-test cells. Judge calls fire synchronously INSIDE the job
 * handler for the judge-based eval types (JSON_REQUIRED_CLOSE,
 * JSON_EXACT_SHAPE_CLOSE, RUBRIC, TEXT_CLOSE) — an entirely separate,
 * unthrottled request stream against the same vendor limit. Real provider
 * request volume for the judge provider could run ~2x the configured cap when
 * judge provider == model provider (e.g. 16 cells concurrently invoking a
 * judge on Anthropic on top of their own already-limited model calls).
 *
 * This is deliberately in-process and additive to (not a replacement for) the
 * BullMQ queue limiter — the queue limiter still bounds job-start rate;
 * ProviderRateLimiter bounds the union of model-call + judge-call request
 * volume against the real vendor limit, which is the actual thing being
 * protected.
 *
 * Sliding-window token bucket: acquire() blocks (via setTimeout) until a slot
 * within the last `durationMs` is free, then reserves it.
 */
@Injectable()
export class ProviderRateLimiter {
  private readonly windows = new Map<EvalProviderENUM, number[]>();

  /** Resolves once a slot is available for `provider`; a no-op for providers with no configured limit (Ollama). */
  async acquire(provider: EvalProviderENUM): Promise<void> {
    const limit = LIMITS[provider];
    if (!limit) return;

    for (;;) {
      const now = Date.now();
      const cutoff = now - limit.durationMs;
      const recent = (this.windows.get(provider) ?? []).filter(
        (t) => t > cutoff,
      );
      if (recent.length < limit.max) {
        recent.push(now);
        this.windows.set(provider, recent);
        return;
      }
      const waitMs = recent[0] + limit.durationMs - now;
      await new Promise((resolve) => setTimeout(resolve, Math.max(waitMs, 10)));
    }
  }
}
