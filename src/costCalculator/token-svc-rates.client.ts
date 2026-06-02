import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import type { RateRow } from './cost-rates.js';

/**
 * Live cost-rate source (H12 "Plan 3"). Fetches per-model pricing from
 * token-svc's catalog (`GET /v1/catalog/models?llm=<slug>`) and converts it to
 * the `RateRow` shape eval-svc's cost math expects.
 *
 * token-svc is the platform's billing source of truth, but its catalog is a
 * CURATED/SPARSE set (only the models the platform bills for) — it does NOT
 * cover every model eval-svc offers for evaluation. So this client is a rate
 * *overlay*: `TokenSvcCostCalculator` tries it first and falls back to the
 * hand-maintained static table for any model token-svc doesn't price. If
 * token-svc is unconfigured or unreachable, every lookup returns null and the
 * caller falls back — eval-svc never hard-depends on token-svc being up.
 *
 * Units: token-svc prices are micro-cents per token (bigint, serialized as a
 * string). 1 micro-cent = 1e-8 USD, so USD-per-1M-tokens = microCents / 100.
 */

const PROVIDER_TO_LLM_SLUG: Partial<Record<EvalProviderENUM, string>> = {
  [EvalProviderENUM.ANTHROPIC]: 'anthropic',
  [EvalProviderENUM.OPENAI]: 'openai',
  [EvalProviderENUM.GEMINI]: 'google',
  // OLLAMA is local/free and never priced here — callers short-circuit it.
};

const CATALOG_TTL_MS = 60 * 60 * 1000; // 1h — catalog prices change rarely.
const FETCH_TIMEOUT_MS = 5000;

/** Defensive parse of the slice of token-svc's response we actually read. */
const CatalogModelsResponseSchema = z.object({
  items: z.array(
    z.object({
      slug: z.string(),
      currentPrice: z
        .object({
          inputMicroCentsPerToken: z.string(),
          outputMicroCentsPerToken: z.string(),
          cacheReadMicroCentsPerToken: z.string().optional(),
        })
        .nullable()
        .optional(),
    }),
  ),
});

interface ProviderRateCache {
  rates: Map<string, RateRow>;
  fetchedAt: number;
}

/** micro-cents/token (string bigint) → USD per 1M tokens. */
function microCentsToUsdPer1M(microCents: string): number {
  return Number(microCents) / 100;
}

@Injectable()
export class TokenSvcRatesClient {
  private readonly log = new Logger(TokenSvcRatesClient.name);
  private readonly baseUrl: string;
  private readonly adminKey: string;
  private readonly cache = new Map<EvalProviderENUM, ProviderRateCache>();

  constructor() {
    this.baseUrl = (process.env.TOKEN_SVC_BASE_URL ?? '').replace(/\/+$/, '');
    this.adminKey = process.env.TOKEN_SVC_ADMIN_KEY ?? '';
  }

  /** True only when both the base URL and an admin key are present. */
  isConfigured(): boolean {
    return Boolean(this.baseUrl) && Boolean(this.adminKey);
  }

  /**
   * Resolve the live rate for one model, or null if token-svc is
   * unconfigured/unreachable or doesn't price this model. Never throws — a
   * null tells the caller to fall back to the static table.
   */
  async getRate(
    provider: EvalProviderENUM,
    modelId: string,
  ): Promise<RateRow | null> {
    const slug = PROVIDER_TO_LLM_SLUG[provider];
    if (!slug || !this.isConfigured()) return null;

    const rates = await this.ratesForProvider(provider, slug);
    return rates?.get(modelId) ?? null;
  }

  private async ratesForProvider(
    provider: EvalProviderENUM,
    llmSlug: string,
  ): Promise<Map<string, RateRow> | null> {
    const cached = this.cache.get(provider);
    if (cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) {
      return cached.rates;
    }

    try {
      const rates = await this.fetchProviderRates(llmSlug);
      this.cache.set(provider, { rates, fetchedAt: Date.now() });
      return rates;
    } catch (e) {
      // Serve the last-known-good cache through a transient token-svc outage
      // rather than dropping every model to fail-closed. Only when we have no
      // prior cache does this return null (→ static-table fallback).
      this.log.warn(
        `token-svc catalog fetch failed for llm=${llmSlug}: ${(e as Error).message}`,
      );
      return cached?.rates ?? null;
    }
  }

  private async fetchProviderRates(
    llmSlug: string,
  ): Promise<Map<string, RateRow>> {
    const url = `${this.baseUrl}/v1/catalog/models?llm=${encodeURIComponent(llmSlug)}`;
    const res = await fetch(url, {
      headers: { 'x-admin-key': this.adminKey },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const body = CatalogModelsResponseSchema.parse(await res.json());

    const rates = new Map<string, RateRow>();
    for (const item of body.items) {
      if (!item.currentPrice) continue; // model with no active price → skip
      rates.set(item.slug, {
        inUsdPer1M: microCentsToUsdPer1M(
          item.currentPrice.inputMicroCentsPerToken,
        ),
        outUsdPer1M: microCentsToUsdPer1M(
          item.currentPrice.outputMicroCentsPerToken,
        ),
        cachedUsdPer1M: item.currentPrice.cacheReadMicroCentsPerToken
          ? microCentsToUsdPer1M(item.currentPrice.cacheReadMicroCentsPerToken)
          : undefined,
      });
    }
    return rates;
  }
}
