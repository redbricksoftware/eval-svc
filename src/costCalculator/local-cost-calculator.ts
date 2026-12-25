import { Injectable } from '@nestjs/common';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { CostCalcInput, CostCalculator } from './cost-calculator.interface.js';
import { rateFor } from './cost-rates.js';
import { costFromRate, estimateFromRate } from './rate-math.js';
import { MAX_OUTPUT_TOKENS } from '../llmMcpClient/drivers/output-budget.js';

/**
 * Worst-case output token budget for a cost ESTIMATE (H13). The previous fixed
 * 256 under-counted real tool-calling output and broke the "never
 * under-estimate" invariant. This is the SAME named const every driver
 * sends as its output cap (L5) — re-exported here so callers and the
 * spec that already import it from this module keep working.
 */
export { MAX_OUTPUT_TOKENS };

/**
 * Static-table cost calculator (the "Plan 2 shim"). Rates come from the
 * hand-maintained `cost-rates.ts` table. This stays the implementation bound to
 * `COST_CALCULATOR_TOKEN` when token-svc is NOT configured, and also backs
 * `TokenSvcCostCalculator`'s fallback path (`rateFor`) when token-svc doesn't
 * price a given model. Cost math lives in `rate-math.ts`, shared with the live
 * calculator so both compute identical numbers.
 */
@Injectable()
export class LocalCostCalculator implements CostCalculator {
  // Not `async`: the body is synchronous (static table). The CostCalculator
  // interface returns a Promise so the live token-svc calculator (which does
  // async HTTP) is a drop-in behind the same DI token.
  calculateCost(input: CostCalcInput): Promise<number | null> {
    if (input.provider === EvalProviderENUM.OLLAMA) return Promise.resolve(0);
    const rate = rateFor(input.provider, input.modelId);
    if (!rate) return Promise.resolve(null);
    return Promise.resolve(costFromRate(rate, input.tokens));
  }

  estimateCost(input: {
    provider: EvalProviderENUM;
    modelId: string;
    promptChars: number;
    expectedOutputTokens?: number;
    extraInputTokens?: number;
  }): Promise<number | null> {
    if (input.provider === EvalProviderENUM.OLLAMA) return Promise.resolve(0);
    const rate = rateFor(input.provider, input.modelId);
    if (!rate) return Promise.resolve(null);
    return Promise.resolve(
      estimateFromRate(
        rate,
        input.promptChars,
        input.expectedOutputTokens ?? MAX_OUTPUT_TOKENS,
        input.extraInputTokens ?? 0,
      ),
    );
  }
}
