import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';

/**
 * Per-million-token USD rates. Plan 2 shim — Plan 3 will fetch live rates from
 * token-svc /catalog/models. Rates here are coarse; treat as conservative
 * upper bounds so the dry-run guard never under-estimates cost.
 *
 * NOTE: These rates are PLACEHOLDERS at draft time. They MUST be reviewed
 * against the live token-svc catalog before any production usage.
 *
 * If a model is missing here, calculateCost returns null and the dry-run
 * estimate-too-high check is skipped (the cell still runs with costUsd=NULL).
 */
export interface RateRow {
  inUsdPer1M: number;
  outUsdPer1M: number;
  cachedUsdPer1M?: number;
}

export const COST_RATES: Record<EvalProviderENUM, Record<string, RateRow>> = {
  ANTHROPIC: {
    'claude-opus-4-7': { inUsdPer1M: 15, outUsdPer1M: 75, cachedUsdPer1M: 1.5 },
    'claude-sonnet-4-6': {
      inUsdPer1M: 3,
      outUsdPer1M: 15,
      cachedUsdPer1M: 0.3,
    },
    'claude-haiku-4-5-20251001': {
      inUsdPer1M: 1,
      outUsdPer1M: 5,
      cachedUsdPer1M: 0.1,
    },
  },
  OPENAI: {
    'gpt-5o': { inUsdPer1M: 5, outUsdPer1M: 20 },
    'gpt-4o': { inUsdPer1M: 5, outUsdPer1M: 15 },
  },
  GEMINI: {
    'gemini-2-pro': { inUsdPer1M: 7, outUsdPer1M: 21 },
    'gemini-1.5-pro': { inUsdPer1M: 3.5, outUsdPer1M: 10.5 },
  },
  OLLAMA: {
    // Local models — always free.
  },
};

export function rateFor(
  provider: EvalProviderENUM,
  modelId: string,
): RateRow | null {
  const providerRates = COST_RATES[provider];
  if (!providerRates) return null;
  return providerRates[modelId] ?? null;
}
