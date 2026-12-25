import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';

/**
 * Per-million-token USD rates (units: USD per 1,000,000 tokens). Plan 2 shim —
 * a future Plan 3 will fetch live rates from token-svc /catalog/models; until
 * then this is the hand-maintained, vetted table. Rates are coarse; treat as
 * conservative upper bounds so the dry-run guard never under-estimates cost.
 *
 * Only real, referenced model IDs are listed (the fictional `gpt-5o` /
 * `gemini-2-pro` placeholders were pruned, H12). OLLAMA is local and always
 * free — `rateFor` returns an explicit zero-rate for any Ollama model so the
 * cost is a real 0 (not "unknown"), and the dry-run guard treats it as passing.
 * A NON-Ollama model that is NOT in this table returns `null`, which the
 * dry-run guard treats as fail-closed (H12).
 */
export interface RateRow {
  inUsdPer1M: number;
  outUsdPer1M: number;
  cachedUsdPer1M?: number;
}

const OLLAMA_FREE_RATE: RateRow = { inUsdPer1M: 0, outUsdPer1M: 0 };

export const COST_RATES: Record<EvalProviderENUM, Record<string, RateRow>> = {
  // Standard prices. A test case holds at most 90,000 characters of prompt, far
  // below the 100k and 272k token marks where long-prompt prices start.
  ANTHROPIC: {
    'claude-fable-5-2': { inUsdPer1M: 8, outUsdPer1M: 40, cachedUsdPer1M: 0.2 },
    'claude-opus-5-6': { inUsdPer1M: 4, outUsdPer1M: 20, cachedUsdPer1M: 0.2 },
    'claude-sonnet-5-6': {
      inUsdPer1M: 2,
      outUsdPer1M: 10,
      cachedUsdPer1M: 0.1,
    },
    'claude-haiku-5-5': {
      inUsdPer1M: 0.1,
      outUsdPer1M: 0.5,
      cachedUsdPer1M: 0.01,
    },
    'claude-sonnet-4-20250514': {
      inUsdPer1M: 3,
      outUsdPer1M: 15,
      cachedUsdPer1M: 0.3,
    },
  },
  OPENAI: {
    'gpt-6.3-astra': { inUsdPer1M: 8, outUsdPer1M: 40 },
    'gpt-6.2-sol': { inUsdPer1M: 2, outUsdPer1M: 10 },
    'gpt-6.1-terra': { inUsdPer1M: 1, outUsdPer1M: 5 },
    'gpt-6-luna': { inUsdPer1M: 0.1, outUsdPer1M: 0.5 },
    'gpt-4.1': { inUsdPer1M: 2, outUsdPer1M: 8, cachedUsdPer1M: 0.5 },
    'gpt-4o-mini': { inUsdPer1M: 0.15, outUsdPer1M: 0.6, cachedUsdPer1M: 0.08 },
  },
  GEMINI: {
    'gemini-4-hydrogen': { inUsdPer1M: 1.5, outUsdPer1M: 7.5 },
    'gemini-4-carbon': { inUsdPer1M: 4, outUsdPer1M: 20 },
    'gemini-4-neon': { inUsdPer1M: 3, outUsdPer1M: 15 },
    'gemini-helium': { inUsdPer1M: 1.5, outUsdPer1M: 7.5 },
    // The price from 2027-01-01; half of it until then.
    'gemini-3.8-flash': { inUsdPer1M: 1.5, outUsdPer1M: 7.5 },
    'gemini-3.5-flash-lite': { inUsdPer1M: 0.3, outUsdPer1M: 2.5 },
    'gemini-2.5-flash': {
      inUsdPer1M: 0.3,
      outUsdPer1M: 2.5,
      cachedUsdPer1M: 0.08,
    },
    'gemini-flash-latest': { inUsdPer1M: 1.5, outUsdPer1M: 7.5 },
    'gemini-pro-latest': { inUsdPer1M: 4, outUsdPer1M: 20 },
  },
  OLLAMA: {
    // Local models — always free (see OLLAMA_FREE_RATE in rateFor).
  },
};

export function rateFor(
  provider: EvalProviderENUM,
  modelId: string,
): RateRow | null {
  // OLLAMA is always free — return an explicit zero rate (a real cost of 0,
  // NOT an "unknown" null) so the dry-run guard passes rather than fail-closed.
  if (provider === EvalProviderENUM.OLLAMA) return OLLAMA_FREE_RATE;
  const providerRates = COST_RATES[provider];
  if (!providerRates) return null;
  return providerRates[modelId] ?? null;
}
