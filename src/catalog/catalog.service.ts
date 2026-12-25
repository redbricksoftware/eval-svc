import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import {
  CatalogResponseDTO,
  CatalogProviderDTO,
  CatalogModelDTO,
} from '../dto/catalog.dto.js';
import { fetchOllamaPinned } from '../llmMcpClient/ollama-ssrf.guard.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import { TokenSvcRatesClient } from '../costCalculator/token-svc-rates.client.js';

interface CachedOllamaModels {
  // EVALSVC-BUG-008: key the cache by the baseUrl it was fetched from. A TTL-only
  // cache served the PREVIOUS Ollama server's models for up to 10 minutes after an
  // admin re-pointed settings.ollamaBaseUrl. A baseUrl mismatch is now a cache miss.
  baseUrl: string;
  models: CatalogModelDTO[];
  fetchedAt: number;
}

export const STATIC_ANTHROPIC_MODELS: CatalogModelDTO[] = [
  { modelId: 'claude-fable-5-2', label: 'Claude Fable 5.2', family: 'claude' },
  { modelId: 'claude-opus-5-6', label: 'Claude Opus 5.6', family: 'claude' },
  {
    modelId: 'claude-sonnet-5-6',
    label: 'Claude Sonnet 5.6',
    family: 'claude',
  },
  { modelId: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', family: 'claude' },
  {
    modelId: 'claude-sonnet-4-20250514',
    label: 'Claude Sonnet 4 (2025-05-14)',
    family: 'claude',
  },
];

export const STATIC_OPENAI_MODELS: CatalogModelDTO[] = [
  { modelId: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', family: 'gpt-6' },
  { modelId: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', family: 'gpt-6' },
  { modelId: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', family: 'gpt-6' },
  { modelId: 'gpt-6-luna', label: 'GPT-6 Luna', family: 'gpt-6' },
  { modelId: 'gpt-4.1', label: 'GPT-4.1', family: 'gpt-4' },
  { modelId: 'gpt-4o-mini', label: 'GPT-4o Mini', family: 'gpt-4o' },
];

export const STATIC_GEMINI_MODELS: CatalogModelDTO[] = [
  {
    modelId: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    family: 'gemini-4',
  },
  { modelId: 'gemini-4-carbon', label: 'Gemini 4 Carbon', family: 'gemini-4' },
  { modelId: 'gemini-4-neon', label: 'Gemini 4 Neon', family: 'gemini-4' },
  { modelId: 'gemini-helium', label: 'Gemini Helium', family: 'gemini-helium' },
  {
    modelId: 'gemini-3.8-flash',
    label: 'Gemini 3.8 Flash',
    family: 'gemini-3',
  },
  {
    modelId: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash-Lite',
    family: 'gemini-3',
  },
  {
    modelId: 'gemini-2.5-flash',
    label: 'Gemini 2.5 Flash',
    family: 'gemini-2.5',
  },
  {
    modelId: 'gemini-flash-latest',
    label: 'Gemini Flash Latest',
    family: 'gemini',
  },
  {
    modelId: 'gemini-pro-latest',
    label: 'Gemini Pro Latest',
    family: 'gemini',
  },
];

const OLLAMA_CACHE_TTL_MS = 30 * 1000; // 30 seconds

/**
 * F3: schema for the slice of Ollama's /api/tags response we actually read.
 * The prior `as`-cast let a missing/non-string `name` through as
 * `modelId: undefined`, and a non-array `models` threw at `.map` (caught by
 * the generic catch, but under the wrong "discovery failed" log message).
 * safeParse below degrades through the SAME staleModels path on ANY
 * validation failure, with an explicit "failed validation" warning.
 */
const OllamaTagsResponseSchema = z.object({
  models: z
    .array(
      z.object({
        name: z.string().min(1),
        details: z.object({ family: z.string().optional() }).optional(),
      }),
    )
    .optional(),
});

@Injectable()
export class CatalogService {
  private readonly log = new Logger(CatalogService.name);
  private ollamaCache: CachedOllamaModels | null = null;
  /**
   * F2: in-flight probe dedupe, keyed by baseUrl (mirrors
   * TokenSvcRatesClient's provider-keyed dedupe in token-svc-rates.client.ts).
   * Without this, concurrent catalog GETs — or a GET racing
   * POST /catalog/ollama/refresh — each fired their own fetchOllamaPinned
   * probe against the Ollama box.
   */
  private readonly ollamaInFlight = new Map<
    string,
    Promise<CatalogModelDTO[]>
  >();

  constructor(
    private readonly settings: EvalSettingsService,
    private readonly ratesClient: TokenSvcRatesClient,
  ) {}

  async getCatalog(): Promise<CatalogResponseDTO> {
    // Source of truth is the eval_settings DB row (seeded once from env at
    // first boot, then env is ignored — see StartupSettingsSeeder). Reading
    // ConfigService here would diverge from what an admin set via the settings
    // page (eval-svc-findings LOW-3).
    const resolved = await this.settings.getResolved();
    const providers: CatalogProviderDTO[] = [];

    // Cloud-provider model menus come from token-svc's catalog (the platform
    // source of truth) when it's configured/reachable, else the static fallback
    // lists. Ollama is NOT sourced here — it's discovered live from the Ollama
    // server below (token-svc can't reach a user's local Ollama box).

    // Fetch all four provider menus in parallel (eval-svc-7). Each branch is
    // independently error-handled: cloudModels() returns the static fallback on
    // any token-svc failure; getOllamaModels() catches errors and returns the
    // last-known-good cache (or []). Promise.all propagates the first rejection,
    // but neither branch should reject — they are both catch-guarded internally.
    const ollamaBaseUrl = resolved.ollamaBaseUrl;
    const [anthropicModels, openaiModels, geminiModels, ollamaModels] =
      await Promise.all([
        this.cloudModels(EvalProviderENUM.ANTHROPIC, STATIC_ANTHROPIC_MODELS),
        this.cloudModels(EvalProviderENUM.OPENAI, STATIC_OPENAI_MODELS),
        this.cloudModels(EvalProviderENUM.GEMINI, STATIC_GEMINI_MODELS),
        ollamaBaseUrl
          ? this.getOllamaModels(ollamaBaseUrl)
          : Promise.resolve([]),
      ]);

    providers.push({
      provider: EvalProviderENUM.ANTHROPIC,
      configured: Boolean(resolved.anthropicApiKey),
      models: anthropicModels,
    });
    providers.push({
      provider: EvalProviderENUM.OPENAI,
      configured: Boolean(resolved.openaiApiKey),
      models: openaiModels,
    });
    providers.push({
      provider: EvalProviderENUM.GEMINI,
      configured: Boolean(resolved.geminiApiKey),
      models: geminiModels,
    });
    providers.push({
      provider: EvalProviderENUM.OLLAMA,
      configured: Boolean(ollamaBaseUrl),
      models: ollamaModels,
    });

    const dto = new CatalogResponseDTO();
    dto.providers = providers;
    return dto;
  }

  /**
   * Cloud-provider model menu from token-svc's catalog, or the static fallback
   * when token-svc is unconfigured/unreachable (`listModels` → null). When
   * token-svc IS reachable its list wins even if shorter — it's the source of
   * truth, so a model retired in token-svc disappears from the picker. (Not for
   * Ollama: that menu is discovered live from the Ollama server.)
   */
  private async cloudModels(
    provider: EvalProviderENUM,
    fallback: CatalogModelDTO[],
  ): Promise<CatalogModelDTO[]> {
    const live = await this.ratesClient.listModels(provider);
    if (live === null) return fallback;
    return live.map((m) => ({ modelId: m.modelId, label: m.label }));
  }

  async refreshOllamaCache(): Promise<void> {
    const { ollamaBaseUrl } = await this.settings.getResolved();
    if (!ollamaBaseUrl) return;
    // M9: force a refetch WITHOUT nulling the cache first. The old code zeroed
    // this.ollamaCache before refetching, so a transient failure during the
    // refetch left the cache empty and discarded the previously-good models.
    await this.getOllamaModels(ollamaBaseUrl, { forceRefresh: true });
  }

  private async getOllamaModels(
    baseUrl: string,
    opts: { forceRefresh?: boolean } = {},
  ): Promise<CatalogModelDTO[]> {
    const now = Date.now();
    // EVALSVC-BUG-008: only a cache entry for THIS baseUrl is a hit; a re-pointed
    // ollamaBaseUrl invalidates the cache even inside the TTL window.
    if (
      !opts.forceRefresh &&
      this.ollamaCache &&
      this.ollamaCache.baseUrl === baseUrl &&
      this.ollamaCache.models.length > 0 &&
      now - this.ollamaCache.fetchedAt < OLLAMA_CACHE_TTL_MS
    ) {
      return this.ollamaCache.models;
    }

    // F2: a probe already in flight for this baseUrl is shared instead of
    // duplicated — covers concurrent cache misses AND a miss racing
    // refreshOllamaCache's forced probe. forceRefresh still bypasses the
    // cache-hit check above; it does NOT bypass sharing an already-running
    // probe (redundant to fire two live requests at once regardless).
    const pending = this.ollamaInFlight.get(baseUrl);
    if (pending) return pending;

    const probe = this.probeOllama(baseUrl);
    this.ollamaInFlight.set(baseUrl, probe);
    try {
      return await probe;
    } finally {
      this.ollamaInFlight.delete(baseUrl);
    }
  }

  /**
   * The live Ollama /api/tags probe — the shared body behind the in-flight
   * dedupe in getOllamaModels(). Never throws: every failure path (SSRF
   * guard, non-OK response, fetch/json error, schema validation) degrades to
   * staleModels, so it's safe for concurrent callers to share this promise.
   */
  private async probeOllama(baseUrl: string): Promise<CatalogModelDTO[]> {
    // Last-known-good fallback is only valid for the SAME server: never serve a
    // previous baseUrl's model list after the admin re-points Ollama.
    const staleModels =
      this.ollamaCache && this.ollamaCache.baseUrl === baseUrl
        ? this.ollamaCache.models
        : [];

    try {
      const response = await fetchOllamaPinned(baseUrl, '/api/tags', {
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        this.log.warn(`Ollama /api/tags returned ${response.status}`);
        // Keep the prior good cache on a non-OK response (same-server only).
        return staleModels;
      }
      // F3: validate the untrusted response instead of an `as`-cast.
      const parsed = OllamaTagsResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        this.log.warn(
          `Ollama /api/tags response failed validation: ${parsed.error.message}`,
        );
        return staleModels;
      }
      // M9: build the fresh list into a LOCAL var and only overwrite the cache
      // once we have a complete, successful result. Any throw above (DNS guard,
      // fetch, json) or a validation failure skips the assignment and returns
      // the prior cache.
      const models: CatalogModelDTO[] = (parsed.data.models ?? []).map((m) => ({
        modelId: m.name,
        label: m.name,
        family: m.details?.family ?? undefined,
      }));
      // F2: stamp fetchedAt at completion time, not the call-time `now` in
      // getOllamaModels — mirrors TokenSvcRatesClient's `Date.now()`-at-write
      // idiom so a slower probe can't regress the cache with a timestamp
      // earlier than a faster one's actual completion.
      this.ollamaCache = { baseUrl, models, fetchedAt: Date.now() };
      return models;
    } catch (e) {
      this.log.warn(`Ollama discovery failed: ${(e as Error).message}`);
      // Transient failure: return (and keep) the last good cache rather than
      // dropping it — but only when it belongs to the same server (see above).
      return staleModels;
    }
  }
}
