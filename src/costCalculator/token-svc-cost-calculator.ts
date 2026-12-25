import { Injectable } from '@nestjs/common';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { CostCalcInput, CostCalculator } from './cost-calculator.interface.js';
import { rateFor, type RateRow } from './cost-rates.js';
import { costFromRate, estimateFromRate } from './rate-math.js';
import { TokenSvcRatesClient } from './token-svc-rates.client.js';
import { MAX_OUTPUT_TOKENS } from '../llmMcpClient/drivers/output-budget.js';

/**
 * H12 "Plan 3" calculator. Resolves rates from token-svc's live catalog first
 * (the billing source of truth), falling back to the hand-maintained static
 * table (`rateFor`) for any model token-svc doesn't price, and finally to null
 * (fail-closed — the dry-run guard refuses the run). The cost ARITHMETIC is
 * identical to `LocalCostCalculator`; only rate resolution differs, so both
 * share `rate-math.ts`.
 *
 * Ollama is NOT short-circuited to free here: token-svc prices Ollama too (so
 * ops can charge local compute), so resolveRate consults the live catalog like
 * any other provider. `rateFor` returns an explicit $0 OLLAMA floor, so an
 * un-priced Ollama model still resolves to free (never null/fail-closed) — but
 * a token-svc-priced Ollama model flows its cost through.
 *
 * Bound to `COST_CALCULATOR_TOKEN` only when token-svc is configured (see
 * CostCalculatorModule); otherwise the module uses LocalCostCalculator, so this
 * class is never exercised without a token-svc target.
 */
@Injectable()
export class TokenSvcCostCalculator implements CostCalculator {
  constructor(private readonly ratesClient: TokenSvcRatesClient) {}

  /**
   * Live rate, then static table, then null. For Ollama the static table always
   * yields a $0 floor (never null), so Ollama is priced-or-free, never
   * fail-closed.
   */
  private async resolveRate(
    provider: EvalProviderENUM,
    modelId: string,
  ): Promise<RateRow | null> {
    const live = await this.ratesClient.getRate(provider, modelId);
    return live ?? rateFor(provider, modelId);
  }

  async calculateCost(input: CostCalcInput): Promise<number | null> {
    const rate = await this.resolveRate(input.provider, input.modelId);
    if (!rate) return null;
    return costFromRate(rate, input.tokens);
  }

  async estimateCost(input: {
    provider: EvalProviderENUM;
    modelId: string;
    promptChars: number;
    expectedOutputTokens?: number;
    extraInputTokens?: number;
  }): Promise<number | null> {
    const rate = await this.resolveRate(input.provider, input.modelId);
    if (!rate) return null;
    return estimateFromRate(
      rate,
      input.promptChars,
      input.expectedOutputTokens ?? MAX_OUTPUT_TOKENS,
      input.extraInputTokens ?? 0,
    );
  }
}
