import { Injectable } from '@nestjs/common';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { CostCalcInput, CostCalculator } from './cost-calculator.interface';
import { rateFor } from './cost-rates';

const CHARS_PER_TOKEN_HEURISTIC = 4;
const DEFAULT_EXPECTED_OUTPUT_TOKENS = 256;

/**
 * Plan 2 shim. Plan 3 will replace this with an HTTP client to token-svc
 * /catalog/models behind the same `CostCalculator` interface (DI token
 * `COST_CALCULATOR_TOKEN`), so callers do not change.
 */
@Injectable()
export class LocalCostCalculator implements CostCalculator {
  async calculateCost(input: CostCalcInput): Promise<number | null> {
    if (input.provider === EvalProviderENUM.OLLAMA) return 0;
    const rate = rateFor(input.provider, input.modelId);
    if (!rate) return null;
    const cached = input.tokens.cached ?? 0;
    const inCost = (input.tokens.in / 1_000_000) * rate.inUsdPer1M;
    const outCost = (input.tokens.out / 1_000_000) * rate.outUsdPer1M;
    const cachedCost = rate.cachedUsdPer1M
      ? (cached / 1_000_000) * rate.cachedUsdPer1M
      : 0;
    return inCost + outCost + cachedCost;
  }

  async estimateCost(input: {
    provider: EvalProviderENUM;
    modelId: string;
    promptChars: number;
    expectedOutputTokens?: number;
  }): Promise<number | null> {
    if (input.provider === EvalProviderENUM.OLLAMA) return 0;
    const rate = rateFor(input.provider, input.modelId);
    if (!rate) return null;
    const inputTokens = Math.ceil(
      input.promptChars / CHARS_PER_TOKEN_HEURISTIC,
    );
    const outputTokens =
      input.expectedOutputTokens ?? DEFAULT_EXPECTED_OUTPUT_TOKENS;
    return (
      (inputTokens / 1_000_000) * rate.inUsdPer1M +
      (outputTokens / 1_000_000) * rate.outUsdPer1M
    );
  }
}
