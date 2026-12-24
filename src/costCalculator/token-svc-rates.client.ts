import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import type { RateRow } from './cost-rates.js';

/**
 * token-svc catalog client (H12 "Plan 3" + catalog source-of-truth). token-svc
 * is the platform's authority for which cloud models exist AND their prices;
 * this client fetches both from `GET /v1/catalog/models?llm=<slug>` and exposes:
 *
 *  - `getRate(provider, modelId)` — per-model rate for the cost calculators.
 *  - `listModels(provider)` — the model menu, so eval-svc's CatalogService can
 *    derive its CLOUD picker from token-svc instead of a hardcoded list.
 *
 * Boundary note: Ollama is **priced** here (OLLAMA → `ollama` slug) so ops can
 * charge for local compute via token-svc, but Ollama **discovery** stays in
 * CatalogService (a live query against the Ollama server) — token-svc has no
 * route to a user's local Ollama box. So `listModels` is meant for cloud
 * providers; `getRate` works for all four.
 *
 * If token-svc is unconfigured or unreachable, every method returns null and
 * the caller falls back (static rate table / static menu) — eval-svc never
 * hard-depends on token-svc being up.
 *
 * Units: token-svc prices are micro-cents per token (bigint, serialized as a
 * string). 1 micro-cent = 1e-8 USD, so USD-per-1M-tokens = microCents / 100.
 */

const PROVIDER_TO_LLM_SLUG: Record<EvalProviderENUM, string> = {
  [EvalProviderENUM.ANTHROPIC]: 'anthropic',
  [EvalProviderENUM.OPENAI]: 'openai',
  [EvalProviderENUM.GEMINI]: 'google',
  // Ollama is priced here (so ops can charge local compute); discovery of which
  // Ollama models exist stays in CatalogService (live Ollama-server query).
  [EvalProviderENUM.OLLAMA]: 'ollama',
};

const CATALOG_TTL_MS = 60 * 60 * 1000; // 1h — catalog prices change rarely.
const FETCH_TIMEOUT_MS = 5000;
/** After a failed fetch. Without it each lookup waits for FETCH_TIMEOUT_MS. */
const RETRY_AFTER_MS = 60_000;

/** Defensive parse of the slice of token-svc's response we actually read. */
const CatalogModelsResponseSchema = z.object({
  items: z.array(
    z.object({
      slug: z.string(),
      displayName: z.string().optional(),
      isActive: z.boolean().optional(),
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

/** One catalog model as eval-svc consumes it: rate (for cost) + label (menu). */
interface ModelEntry {
  rate: RateRow | null;
  label: string;
  isActive: boolean;
}

export interface CatalogModelSummary {
  modelId: string;
  label: string;
}

interface ProviderCatalogCache {
  models: Map<string, ModelEntry>;
  fetchedAt: number;
}

/**
 * micro-cents/token (string bigint) → USD per 1M tokens, or null if the price
 * string is not a finite number. eval-svc-02-F3: token-svc only validates the
 * price field as a string, so a malformed/empty value would otherwise yield NaN
 * — and a NaN cost compared against EVAL_HARD_CEILING_MAX_USD is always false,
 * silently no-opping the budget safety cap. Returning null here makes the whole
 * rate fall back to the static table instead of producing NaN cost.
 */
function microCentsToUsdPer1M(microCents: string): number | null {
  const usd = Number(microCents) / 100;
  return Number.isFinite(usd) ? usd : null;
}

/**
 * Build a RateRow from a token-svc price, or null if any required price field
 * is non-finite (eval-svc-02-F3). A partially-bad price is treated as no rate
 * so the caller's static-table fallback engages rather than persisting NaN cost.
 */
function rateRowFromPrice(price: {
  inputMicroCentsPerToken: string;
  outputMicroCentsPerToken: string;
  cacheReadMicroCentsPerToken?: string;
}): RateRow | null {
  const inUsdPer1M = microCentsToUsdPer1M(price.inputMicroCentsPerToken);
  const outUsdPer1M = microCentsToUsdPer1M(price.outputMicroCentsPerToken);
  if (inUsdPer1M === null || outUsdPer1M === null) return null;
  const cachedUsdPer1M = price.cacheReadMicroCentsPerToken
    ? microCentsToUsdPer1M(price.cacheReadMicroCentsPerToken)
    : undefined;
  return {
    inUsdPer1M,
    outUsdPer1M,
    // A bad cache-read price is non-fatal: drop it (undefined), keep in/out.
    cachedUsdPer1M: cachedUsdPer1M ?? undefined,
  };
}

@Injectable()
export class TokenSvcRatesClient {
  private readonly log = new Logger(TokenSvcRatesClient.name);
  private readonly baseUrl: string;
  private readonly adminKey: string;
  private readonly cache = new Map<EvalProviderENUM, ProviderCatalogCache>();
  /** When the last fetch for a provider failed (eval-svc-002-04). */
  private readonly failedAt = new Map<EvalProviderENUM, number>();
  /**
   * eval-svc-02-F6: in-flight fetch dedupe. When several cells in a slice miss
   * the cache for the same provider concurrently (cold start / TTL boundary),
   * they share one token-svc GET instead of each firing an authenticated
   * request (thundering herd of x-admin-key calls).
   */
  private readonly inFlight = new Map<
    EvalProviderENUM,
    Promise<Map<string, ModelEntry>>
  >();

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
   * unconfigured/unreachable or doesn't price this model. Never throws.
   */
  async getRate(
    provider: EvalProviderENUM,
    modelId: string,
  ): Promise<RateRow | null> {
    if (!this.isConfigured()) return null;
    const catalog = await this.catalogForProvider(provider);
    return catalog?.get(modelId)?.rate ?? null;
  }

  /**
   * The active models token-svc lists for a provider, as a picker menu, or null
   * if token-svc is unconfigured/unreachable (→ caller uses its static menu).
   * Intended for cloud providers; Ollama discovery stays in CatalogService.
   */
  async listModels(
    provider: EvalProviderENUM,
  ): Promise<CatalogModelSummary[] | null> {
    if (!this.isConfigured()) return null;
    const catalog = await this.catalogForProvider(provider);
    if (!catalog) return null;
    return [...catalog.entries()]
      .filter(([, m]) => m.isActive)
      .map(([slug, m]) => ({ modelId: slug, label: m.label }));
  }

  private async catalogForProvider(
    provider: EvalProviderENUM,
  ): Promise<Map<string, ModelEntry> | null> {
    const cached = this.cache.get(provider);
    if (cached && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) {
      return cached.models;
    }
    const failedAt = this.failedAt.get(provider);
    if (failedAt !== undefined && Date.now() - failedAt < RETRY_AFTER_MS) {
      return cached?.models ?? null;
    }

    // eval-svc-02-F6: if a fetch for this provider is already in flight, await
    // it instead of issuing a second authenticated GET.
    const pending = this.inFlight.get(provider);
    if (pending) {
      try {
        return await pending;
      } catch {
        // The in-flight owner already logged + handles the fallback below;
        // fall through to the shared cached-or-null path.
        return cached?.models ?? null;
      }
    }

    const fetchPromise = this.fetchProviderCatalog(
      PROVIDER_TO_LLM_SLUG[provider],
    );
    this.inFlight.set(provider, fetchPromise);
    try {
      const models = await fetchPromise;
      this.cache.set(provider, { models, fetchedAt: Date.now() });
      this.failedAt.delete(provider);
      return models;
    } catch (e) {
      // Serve the last-known-good cache through a transient token-svc outage
      // rather than dropping everything. Only with no prior cache → null.
      this.failedAt.set(provider, Date.now());
      this.log.warn(
        `token-svc catalog fetch failed for ${provider}: ${(e as Error).message}`,
      );
      return cached?.models ?? null;
    } finally {
      this.inFlight.delete(provider);
    }
  }

  private async fetchProviderCatalog(
    llmSlug: string,
  ): Promise<Map<string, ModelEntry>> {
    const url = `${this.baseUrl}/v1/catalog/models?llm=${encodeURIComponent(llmSlug)}`;
    const res = await fetch(url, {
      headers: { 'x-admin-key': this.adminKey },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const body = CatalogModelsResponseSchema.parse(await res.json());

    const models = new Map<string, ModelEntry>();
    for (const item of body.items) {
      const price = item.currentPrice;
      models.set(item.slug, {
        label: item.displayName ?? item.slug,
        isActive: item.isActive ?? true,
        rate: price ? rateRowFromPrice(price) : null,
      });
    }
    return models;
  }
}
