import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { EvalSettingsResolved } from '@kineticflux/shared-dto/eval/eval-settings.dto';
import { CatalogService } from './catalog.service.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';

/**
 * Stub EvalSettingsService.getResolved(). The catalog now reads provider
 * config from the eval_settings DB row (via EvalSettingsService), NOT env, so
 * an admin's settings-page edits are reflected (eval-svc-findings LOW-3).
 */
function makeSettings(
  overrides: Partial<EvalSettingsResolved> = {},
): EvalSettingsService {
  const resolved: EvalSettingsResolved = {
    judgeModelProvider: EvalProviderENUM.ANTHROPIC,
    judgeModelId: 'claude-sonnet-4-6',
    ollamaBaseUrl: null,
    anthropicApiKey: null,
    openaiApiKey: null,
    geminiApiKey: null,
    ...overrides,
  };
  return {
    getResolved: () => Promise.resolve(resolved),
  } as unknown as EvalSettingsService;
}

describe('CatalogService', () => {
  it('returns all 4 providers', async () => {
    const service = new CatalogService(
      makeSettings({ anthropicApiKey: 'sk-test' }),
    );
    const catalog = await service.getCatalog();
    const providers = catalog.providers.map((p) => p.provider);
    expect(providers).toContain(EvalProviderENUM.ANTHROPIC);
    expect(providers).toContain(EvalProviderENUM.OPENAI);
    expect(providers).toContain(EvalProviderENUM.GEMINI);
    expect(providers).toContain(EvalProviderENUM.OLLAMA);
  });

  it('marks Anthropic as configured when the DB has an API key', async () => {
    const service = new CatalogService(
      makeSettings({ anthropicApiKey: 'sk-test' }),
    );
    const catalog = await service.getCatalog();
    const anthropic = catalog.providers.find(
      (p) => p.provider === EvalProviderENUM.ANTHROPIC,
    )!;
    expect(anthropic.configured).toBe(true);
  });

  it('marks Anthropic as not configured when the DB key is missing', async () => {
    const service = new CatalogService(makeSettings());
    const catalog = await service.getCatalog();
    const anthropic = catalog.providers.find(
      (p) => p.provider === EvalProviderENUM.ANTHROPIC,
    )!;
    expect(anthropic.configured).toBe(false);
  });

  it('returns static models for cloud providers', async () => {
    const service = new CatalogService(makeSettings());
    const catalog = await service.getCatalog();
    const anthropic = catalog.providers.find(
      (p) => p.provider === EvalProviderENUM.ANTHROPIC,
    )!;
    expect(anthropic.models.length).toBeGreaterThan(0);
    expect(anthropic.models[0].modelId).toBeTruthy();
  });

  it('ollama not configured when the DB ollamaBaseUrl is null', async () => {
    const service = new CatalogService(makeSettings());
    const catalog = await service.getCatalog();
    const ollama = catalog.providers.find(
      (p) => p.provider === EvalProviderENUM.OLLAMA,
    )!;
    expect(ollama.configured).toBe(false);
    expect(ollama.models).toHaveLength(0);
  });

  it('keeps the prior cached models when a forced refresh throws (M9)', async () => {
    const dbUrl = 'http://ollama.internal:11434';
    const service = new CatalogService(makeSettings({ ollamaBaseUrl: dbUrl }));

    // 1. First probe succeeds and populates the cache.
    const okSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'qwen3:latest' }] }), {
        status: 200,
      }),
    );
    try {
      const first = await service.getCatalog();
      const ollamaFirst = first.providers.find(
        (p) => p.provider === EvalProviderENUM.OLLAMA,
      )!;
      expect(ollamaFirst.models.map((m) => m.modelId)).toContain(
        'qwen3:latest',
      );
    } finally {
      okSpy.mockRestore();
    }

    // 2. A forced refresh whose fetch rejects must NOT clobber the good cache.
    const failSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('ECONNRESET'));
    try {
      await service.refreshOllamaCache(); // throws internally, caught + logged
    } finally {
      failSpy.mockRestore();
    }

    // 3. The catalog still serves the previously-cached model (cache survived).
    const afterFail = await service.getCatalog();
    const ollamaAfter = afterFail.providers.find(
      (p) => p.provider === EvalProviderENUM.OLLAMA,
    )!;
    expect(ollamaAfter.models.map((m) => m.modelId)).toContain('qwen3:latest');
  });

  it('uses the DB-sourced ollamaBaseUrl when probing Ollama models', async () => {
    const dbUrl = 'http://ollama.internal:11434';
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'qwen3:latest' }] }), {
        status: 200,
      }),
    );
    try {
      const service = new CatalogService(
        makeSettings({ ollamaBaseUrl: dbUrl }),
      );
      const catalog = await service.getCatalog();
      const ollama = catalog.providers.find(
        (p) => p.provider === EvalProviderENUM.OLLAMA,
      )!;
      expect(ollama.configured).toBe(true);
      expect(ollama.models.map((m) => m.modelId)).toContain('qwen3:latest');
      // The probe targeted the DB-configured base URL, not an env value.
      expect(fetchSpy).toHaveBeenCalledWith(
        `${dbUrl}/api/tags`,
        expect.anything(),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
