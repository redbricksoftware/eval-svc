import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';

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
  ANTHROPIC: {
    'claude-opus-4-7': { inUsdPer1M: 15, outUsdPer1M: 75, cachedUsdPer1M: 1.5 },
    'claude-sonnet-4-6': {
      inUsdPer1M: 3,
      outUsdPer1M: 15,
      cachedUsdPer1M: 0.3,
    },
    // Bare `claude-haiku-4-5` — matches both eval-svc's runtime catalog
    // (CatalogService STATIC_ANTHROPIC_MODELS) and token-svc's catalog slug.
    // (Previously keyed `claude-haiku-4-5-20251001`, which never matched the
    // runtime model id, so the rate was dead — found while wiring H12 Plan 3.)
    'claude-haiku-4-5': {
      inUsdPer1M: 1,
      outUsdPer1M: 5,
      cachedUsdPer1M: 0.1,
    },
  },
  OPENAI: {
    'gpt-4o': { inUsdPer1M: 5, outUsdPer1M: 15 },
    'gpt-4o-mini': { inUsdPer1M: 0.15, outUsdPer1M: 0.60 },
    'gpt-4-turbo': { inUsdPer1M: 10, outUsdPer1M: 30 },
  },
  GEMINI: {
    'gemini-1.5-pro': { inUsdPer1M: 3.5, outUsdPer1M: 10.5 },
    'gemini-2.0-flash': { inUsdPer1M: 0.10, outUsdPer1M: 0.40 },
    'gemini-1.5-flash': { inUsdPer1M: 0.075, outUsdPer1M: 0.30 },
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
