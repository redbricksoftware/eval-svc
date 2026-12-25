import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';

export interface CostCalcInput {
  provider: EvalProviderENUM;
  modelId: string;
  tokens: { in: number; out: number; cached?: number };
}

export interface CostEstimateInput {
  provider: EvalProviderENUM;
  modelId: string;
  promptChars: number;
  expectedOutputTokens?: number;
  /** Additional conservative input token allowance (e.g. attached images). */
  extraInputTokens?: number;
}

/**
 * Returns USD cost for the given token usage. Returns null when the
 * (provider, modelId) pair is unknown so the cell can persist costUsd=NULL
 * with errorCode COST_CALC_UNAVAILABLE.
 */
export interface CostCalculator {
  calculateCost(input: CostCalcInput): Promise<number | null>;
  /** Pre-call estimate from prompt size (chars). */
  estimateCost(input: CostEstimateInput): Promise<number | null>;
}
