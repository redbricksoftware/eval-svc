import { Injectable } from '@nestjs/common';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { CostCalcInput, CostCalculator } from './cost-calculator.interface.js';
import { rateFor } from './cost-rates.js';
import { MAX_OUTPUT_TOKENS } from '../llmMcpClient/drivers/output-budget.js';

const CHARS_PER_TOKEN_HEURISTIC = 4;

/**
 * Worst-case output token budget for a cost ESTIMATE (H13). The previous fixed
 * 256 under-counted real tool-calling output and broke the "never
 * under-estimate" invariant. This is the SAME named const the Anthropic driver
 * applies as its `max_tokens` cap (L5) — re-exported here so callers and the
 * spec that already import it from this module keep working.
 */
export { MAX_OUTPUT_TOKENS };

/**
 * Plan 2 shim. Plan 3 will replace this with an HTTP client to token-svc
 * /catalog/models behind the same `CostCalculator` interface (DI token
 * `COST_CALCULATOR_TOKEN`), so callers do not change.
 */
@Injectable()
export class LocalCostCalculator implements CostCalculator {
  // Not `async`: the body is synchronous (Plan 2 shim). The CostCalculator
  // interface still returns a Promise because Plan 3 swaps in an HTTP client to
  // token-svc, so callers stay async-agnostic.
  calculateCost(input: CostCalcInput): Promise<number | null> {
    if (input.provider === EvalProviderENUM.OLLAMA) return Promise.resolve(0);
    const rate = rateFor(input.provider, input.modelId);
    if (!rate) return Promise.resolve(null);
    const cached = input.tokens.cached ?? 0;
    const inCost = (input.tokens.in / 1_000_000) * rate.inUsdPer1M;
    const outCost = (input.tokens.out / 1_000_000) * rate.outUsdPer1M;
    const cachedCost = rate.cachedUsdPer1M
      ? (cached / 1_000_000) * rate.cachedUsdPer1M
      : 0;
    return Promise.resolve(inCost + outCost + cachedCost);
  }

  estimateCost(input: {
    provider: EvalProviderENUM;
    modelId: string;
    promptChars: number;
    expectedOutputTokens?: number;
  }): Promise<number | null> {
    if (input.provider === EvalProviderENUM.OLLAMA) return Promise.resolve(0);
    const rate = rateFor(input.provider, input.modelId);
    if (!rate) return Promise.resolve(null);
    const inputTokens = Math.ceil(
      input.promptChars / CHARS_PER_TOKEN_HEURISTIC,
    );
    const outputTokens = input.expectedOutputTokens ?? MAX_OUTPUT_TOKENS;
    return Promise.resolve(
      (inputTokens / 1_000_000) * rate.inUsdPer1M +
        (outputTokens / 1_000_000) * rate.outUsdPer1M,
    );
  }
}
