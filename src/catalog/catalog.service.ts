import { Injectable, Logger } from '@nestjs/common';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import {
  CatalogResponseDTO,
  CatalogProviderDTO,
  CatalogModelDTO,
} from '@kineticflux/shared-dto/eval/catalog.dto';
import { assertOllamaUrlSafe } from '../llmMcpClient/ollama-ssrf.guard.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';

interface CachedOllamaModels {
  models: CatalogModelDTO[];
  fetchedAt: number;
}

const STATIC_ANTHROPIC_MODELS: CatalogModelDTO[] = [
  { modelId: 'claude-opus-4-7', label: 'Claude Opus 4.7', family: 'claude' },
  {
    modelId: 'claude-sonnet-4-6',
    label: 'Claude Sonnet 4.6',
    family: 'claude',
  },
  { modelId: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', family: 'claude' },
];

const STATIC_OPENAI_MODELS: CatalogModelDTO[] = [
  { modelId: 'gpt-4o', label: 'GPT-4o', family: 'gpt-4' },
  { modelId: 'gpt-4o-mini', label: 'GPT-4o Mini', family: 'gpt-4' },
  { modelId: 'gpt-4-turbo', label: 'GPT-4 Turbo', family: 'gpt-4' },
];

const STATIC_GEMINI_MODELS: CatalogModelDTO[] = [
  {
    modelId: 'gemini-2.0-flash',
    label: 'Gemini 2.0 Flash',
    family: 'gemini-2',
  },
  { modelId: 'gemini-1.5-pro', label: 'Gemini 1.5 Pro', family: 'gemini-1.5' },
  {
    modelId: 'gemini-1.5-flash',
    label: 'Gemini 1.5 Flash',
    family: 'gemini-1.5',
  },
];

const OLLAMA_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

@Injectable()
export class CatalogService {
  private readonly log = new Logger(CatalogService.name);
  private ollamaCache: CachedOllamaModels | null = null;

  constructor(private readonly settings: EvalSettingsService) {}

  async getCatalog(): Promise<CatalogResponseDTO> {
    // Source of truth is the eval_settings DB row (seeded once from env at
    // first boot, then env is ignored — see StartupSettingsSeeder). Reading
    // ConfigService here would diverge from what an admin set via the settings
    // page (eval-svc-findings LOW-3).
    const resolved = await this.settings.getResolved();
    const providers: CatalogProviderDTO[] = [];

    // Anthropic
    providers.push({
      provider: EvalProviderENUM.ANTHROPIC,
      configured: Boolean(resolved.anthropicApiKey),
      models: STATIC_ANTHROPIC_MODELS,
    });

    // OpenAI
    providers.push({
      provider: EvalProviderENUM.OPENAI,
      configured: Boolean(resolved.openaiApiKey),
      models: STATIC_OPENAI_MODELS,
    });

    // Gemini
    providers.push({
      provider: EvalProviderENUM.GEMINI,
      configured: Boolean(resolved.geminiApiKey),
      models: STATIC_GEMINI_MODELS,
    });

    // Ollama
    const ollamaBaseUrl = resolved.ollamaBaseUrl;
    const ollamaModels = ollamaBaseUrl
      ? await this.getOllamaModels(ollamaBaseUrl)
      : [];
    providers.push({
      provider: EvalProviderENUM.OLLAMA,
      configured: Boolean(ollamaBaseUrl),
      models: ollamaModels,
    });

    const dto = new CatalogResponseDTO();
    dto.providers = providers;
    return dto;
  }

  async refreshOllamaCache(): Promise<void> {
    const { ollamaBaseUrl } = await this.settings.getResolved();
    if (!ollamaBaseUrl) return;
    this.ollamaCache = null;
    await this.getOllamaModels(ollamaBaseUrl);
  }

  private async getOllamaModels(baseUrl: string): Promise<CatalogModelDTO[]> {
    const now = Date.now();
    if (
      this.ollamaCache &&
      now - this.ollamaCache.fetchedAt < OLLAMA_CACHE_TTL_MS
    ) {
      return this.ollamaCache.models;
    }

    try {
      await assertOllamaUrlSafe(baseUrl);
      const response = await fetch(`${baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        this.log.warn(`Ollama /api/tags returned ${response.status}`);
        return this.ollamaCache?.models ?? [];
      }
      const body = (await response.json()) as {
        models?: Array<{ name: string; details?: { family?: string } }>;
      };
      const models: CatalogModelDTO[] = (body.models ?? []).map((m) => ({
        modelId: m.name,
        label: m.name,
        family: m.details?.family ?? undefined,
      }));
      this.ollamaCache = { models, fetchedAt: now };
      return models;
    } catch (e) {
      this.log.warn(`Ollama discovery failed: ${(e as Error).message}`);
      return this.ollamaCache?.models ?? [];
    }
  }
}
