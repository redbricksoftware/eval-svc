import { Logger } from '@nestjs/common';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalSettingsResolved } from '../dto/eval-settings.dto.js';
import { CatalogService } from './catalog.service.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import type {
  CatalogModelSummary,
  TokenSvcRatesClient,
} from '../costCalculator/token-svc-rates.client.js';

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
    judgeModelId: 'claude-sonnet-5-6',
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

/**
 * Stub TokenSvcRatesClient. By default `listModels` returns null (token-svc
 * unconfigured/unreachable), so the catalog uses its STATIC cloud fallback
 * lists — which is what the existing assertions expect. Pass a `listModels` to
 * exercise the token-svc-sourced menu.
 */
function makeRatesClient(
  listModels: (
    p: EvalProviderENUM,
  ) => Promise<CatalogModelSummary[] | null> = () => Promise.resolve(null),
): TokenSvcRatesClient {
  return {
    isConfigured: () => false,
    listModels,
    getRate: () => Promise.resolve(null),
  } as unknown as TokenSvcRatesClient;
}

describe('CatalogService', () => {
  it('returns all 4 providers', async () => {
    const service = new CatalogService(
      makeSettings({ anthropicApiKey: 'sk-test' }),
      makeRatesClient(),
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
      makeRatesClient(),
    );
    const catalog = await service.getCatalog();
    const anthropic = catalog.providers.find(
      (p) => p.provider === EvalProviderENUM.ANTHROPIC,
    )!;
    expect(anthropic.configured).toBe(true);
  });

  it('marks Anthropic as not configured when the DB key is missing', async () => {
    const service = new CatalogService(makeSettings(), makeRatesClient());
    const catalog = await service.getCatalog();
    const anthropic = catalog.providers.find(
      (p) => p.provider === EvalProviderENUM.ANTHROPIC,
    )!;
    expect(anthropic.configured).toBe(false);
  });

  it('falls back to static cloud models when token-svc is not configured', async () => {
    const service = new CatalogService(makeSettings(), makeRatesClient());
    const catalog = await service.getCatalog();
    const anthropic = catalog.providers.find(
      (p) => p.provider === EvalProviderENUM.ANTHROPIC,
    )!;
    expect(anthropic.models.length).toBeGreaterThan(0);
    expect(anthropic.models[0].modelId).toBeTruthy();
  });

  it('sources cloud models from token-svc when it lists them (source of truth)', async () => {
    const service = new CatalogService(
      makeSettings(),
      makeRatesClient((p) =>
        Promise.resolve(
          p === EvalProviderENUM.OPENAI
            ? [{ modelId: 'gpt-5', label: 'GPT-5' }]
            : null,
        ),
      ),
    );
    const catalog = await service.getCatalog();
    const openai = catalog.providers.find(
      (p) => p.provider === EvalProviderENUM.OPENAI,
    )!;
    // token-svc's list wins — exactly its models, not the static fallback.
    expect(openai.models).toEqual([{ modelId: 'gpt-5', label: 'GPT-5' }]);
  });

  it('ollama not configured when the DB ollamaBaseUrl is null', async () => {
    const service = new CatalogService(makeSettings(), makeRatesClient());
    const catalog = await service.getCatalog();
    const ollama = catalog.providers.find(
      (p) => p.provider === EvalProviderENUM.OLLAMA,
    )!;
    expect(ollama.configured).toBe(false);
    expect(ollama.models).toHaveLength(0);
  });

  it('discovers Ollama models live (NOT from token-svc) even when token-svc lists cloud models', async () => {
    // EVALSVC-SEC-001: a literal IP (not a hostname) so this test exercises
    // "DB-sourced ollamaBaseUrl is honored" without depending on real DNS
    // resolution of a fake hostname — fetchOllamaPinned now actually resolves
    // DNS names in every environment (EVALSVC-SEC-002), which a non-existent
    // hostname like the old `ollama.internal` would fail.
    const dbUrl = 'http://8.8.8.8:11434';
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'qwen3:latest' }] }), {
        status: 200,
      }),
    );
    try {
      // token-svc lists cloud models, but Ollama must still come from the live
      // server probe — token-svc can't reach the local Ollama box.
      const service = new CatalogService(
        makeSettings({ ollamaBaseUrl: dbUrl }),
        makeRatesClient(() =>
          Promise.resolve([{ modelId: 'gpt-5', label: 'GPT-5' }]),
        ),
      );
      const catalog = await service.getCatalog();
      const ollama = catalog.providers.find(
        (p) => p.provider === EvalProviderENUM.OLLAMA,
      )!;
      expect(ollama.models.map((m) => m.modelId)).toContain('qwen3:latest');
      expect(fetchSpy).toHaveBeenCalledWith(
        `${dbUrl}/api/tags`,
        expect.anything(),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('keeps the prior cached models when a forced refresh throws (M9)', async () => {
    // EVALSVC-SEC-001: a literal IP (not a hostname) so this test exercises
    // "DB-sourced ollamaBaseUrl is honored" without depending on real DNS
    // resolution of a fake hostname — fetchOllamaPinned now actually resolves
    // DNS names in every environment (EVALSVC-SEC-002), which a non-existent
    // hostname like the old `ollama.internal` would fail.
    const dbUrl = 'http://8.8.8.8:11434';
    const service = new CatalogService(
      makeSettings({ ollamaBaseUrl: dbUrl }),
      makeRatesClient(),
    );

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

  it('re-probes the new server and never serves the old one after ollamaBaseUrl changes (EVALSVC-BUG-008)', async () => {
    // Mutable base URL the settings stub returns — simulates an admin PATCHing
    // settings.ollamaBaseUrl to a different Ollama server.
    let currentBaseUrl = 'http://8.8.8.8:11434';
    const settings = {
      getResolved: () =>
        Promise.resolve({
          judgeModelProvider: EvalProviderENUM.ANTHROPIC,
          judgeModelId: 'claude-sonnet-5-6',
          ollamaBaseUrl: currentBaseUrl,
          anthropicApiKey: null,
          openaiApiKey: null,
          geminiApiKey: null,
        }),
    } as unknown as EvalSettingsService;

    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input) => {
        // fetchOllamaPinned always passes a string URL, but the RequestInfo
        // union also admits Request — narrow it so the Request arm can't
        // stringify to '[object Object]' and silently pick the wrong branch.
        const url = input instanceof Request ? input.url : String(input);
        const name = url.startsWith('http://8.8.8.8')
          ? 'server-a:latest'
          : 'server-b:latest';
        return Promise.resolve(
          new Response(JSON.stringify({ models: [{ name }] }), {
            status: 200,
          }),
        );
      });

    try {
      const service = new CatalogService(settings, makeRatesClient());

      // 1. First probe against server A populates the cache.
      const first = await service.getCatalog();
      expect(
        first.providers
          .find((p) => p.provider === EvalProviderENUM.OLLAMA)!
          .models.map((m) => m.modelId),
      ).toContain('server-a:latest');

      // 2. Admin re-points ollamaBaseUrl to a different server (still inside the
      //    TTL window).
      currentBaseUrl = 'http://9.9.9.9:11434';

      // 3. The catalog must re-probe the NEW server and must NOT serve server
      //    A's cached models (the pre-BUG-008 cache was TTL-only).
      const second = await service.getCatalog();
      const modelIds = second.providers
        .find((p) => p.provider === EvalProviderENUM.OLLAMA)!
        .models.map((m) => m.modelId);
      expect(modelIds).toContain('server-b:latest');
      expect(modelIds).not.toContain('server-a:latest');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('uses the DB-sourced ollamaBaseUrl when probing Ollama models', async () => {
    // EVALSVC-SEC-001: a literal IP (not a hostname) so this test exercises
    // "DB-sourced ollamaBaseUrl is honored" without depending on real DNS
    // resolution of a fake hostname — fetchOllamaPinned now actually resolves
    // DNS names in every environment (EVALSVC-SEC-002), which a non-existent
    // hostname like the old `ollama.internal` would fail.
    const dbUrl = 'http://8.8.8.8:11434';
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'qwen3:latest' }] }), {
        status: 200,
      }),
    );
    try {
      const service = new CatalogService(
        makeSettings({ ollamaBaseUrl: dbUrl }),
        makeRatesClient(),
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

  // F2: in-flight probe dedupe.
  it('coalesces concurrent probes for the same Ollama baseUrl into a single fetch (F2)', async () => {
    const dbUrl = 'http://8.8.8.8:11434';
    let resolveFetch!: (value: Response) => void;
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    try {
      const service = new CatalogService(
        makeSettings({ ollamaBaseUrl: dbUrl }),
        makeRatesClient(),
      );

      // Fire two concurrent getCatalog() calls — both miss the (empty)
      // cache and should share ONE Ollama probe, not fire two.
      const p1 = service.getCatalog();
      const p2 = service.getCatalog();

      // Flush every pending microtask (a macrotask boundary guarantees this
      // regardless of exactly how many awaits sit between the call and the
      // fetch) so both calls have had the chance to reach — and share — the
      // in-flight probe before it resolves.
      await new Promise((resolve) => setImmediate(resolve));
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      resolveFetch(
        new Response(JSON.stringify({ models: [{ name: 'qwen3:latest' }] }), {
          status: 200,
        }),
      );

      const [first, second] = await Promise.all([p1, p2]);
      for (const catalog of [first, second]) {
        const ollama = catalog.providers.find(
          (p) => p.provider === EvalProviderENUM.OLLAMA,
        )!;
        expect(ollama.models.map((m) => m.modelId)).toContain('qwen3:latest');
      }
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // F5: test gap — second call inside the TTL must not re-probe.
  it('does not re-probe Ollama on a second getCatalog() call within the TTL (F5)', async () => {
    const dbUrl = 'http://8.8.8.8:11434';
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'qwen3:latest' }] }), {
        status: 200,
      }),
    );
    try {
      const service = new CatalogService(
        makeSettings({ ollamaBaseUrl: dbUrl }),
        makeRatesClient(),
      );
      await service.getCatalog();
      await service.getCatalog();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // F5: test gap — the `!response.ok` branch.
  it('falls back to stale models and warns when Ollama /api/tags responds non-OK (F5)', async () => {
    const dbUrl = 'http://8.8.8.8:11434';
    const service = new CatalogService(
      makeSettings({ ollamaBaseUrl: dbUrl }),
      makeRatesClient(),
    );

    // 1. First probe succeeds and populates the cache (the staleModels
    // source for step 2).
    const okSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'qwen3:latest' }] }), {
        status: 200,
      }),
    );
    try {
      await service.getCatalog();
    } finally {
      okSpy.mockRestore();
    }

    // 2. A forced refresh that gets a non-OK response must keep the prior
    // good cache and log a warning, not throw or empty the models out.
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const badSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 503 }));
    try {
      await service.refreshOllamaCache();
    } finally {
      badSpy.mockRestore();
    }

    const after = await service.getCatalog();
    const ollama = after.providers.find(
      (p) => p.provider === EvalProviderENUM.OLLAMA,
    )!;
    expect(ollama.models.map((m) => m.modelId)).toEqual(['qwen3:latest']);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Ollama /api/tags returned 503'),
    );
    warnSpy.mockRestore();
  });

  // F5: test gap — refreshOllamaCache() early-returns on a null baseUrl.
  it('refreshOllamaCache is a no-op when ollamaBaseUrl is null (F5)', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    try {
      const service = new CatalogService(makeSettings(), makeRatesClient());
      await service.refreshOllamaCache();
      expect(fetchSpy).not.toHaveBeenCalled();
      // A guard-less path would still reach fetchOllamaPinned's URL parsing
      // on a null baseUrl, fail there, and log "Ollama discovery failed:
      // ..." — so "no warning at all" is the signal that the early return
      // fired before any of that.
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  // F3: schema validation of the untrusted /api/tags response.
  it('falls back to stale models and warns when an Ollama model entry has a missing/empty name (F3)', async () => {
    const dbUrl = 'http://8.8.8.8:11434';
    const service = new CatalogService(
      makeSettings({ ollamaBaseUrl: dbUrl }),
      makeRatesClient(),
    );

    // 1. Populate the cache with a good probe.
    const okSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'qwen3:latest' }] }), {
        status: 200,
      }),
    );
    try {
      await service.getCatalog();
    } finally {
      okSpy.mockRestore();
    }

    // 2. A forced refresh whose response has a malformed entry (empty name)
    // must fail schema validation and degrade to the prior good cache —
    // never emit an empty/undefined-id model.
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const badSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: '' }] }), {
        status: 200,
      }),
    );
    try {
      await service.refreshOllamaCache();
    } finally {
      badSpy.mockRestore();
    }

    const after = await service.getCatalog();
    const ollama = after.providers.find(
      (p) => p.provider === EvalProviderENUM.OLLAMA,
    )!;
    expect(ollama.models.map((m) => m.modelId)).toEqual(['qwen3:latest']);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Ollama /api/tags response failed validation'),
    );
    warnSpy.mockRestore();
  });

  it('falls back to stale models and warns when Ollama returns a non-array `models` field (F3)', async () => {
    const dbUrl = 'http://8.8.8.8:11434';
    const service = new CatalogService(
      makeSettings({ ollamaBaseUrl: dbUrl }),
      makeRatesClient(),
    );

    // 1. Populate the cache with a good probe.
    const okSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'qwen3:latest' }] }), {
        status: 200,
      }),
    );
    try {
      await service.getCatalog();
    } finally {
      okSpy.mockRestore();
    }

    // 2. A malformed, non-array `models` field must fail schema validation
    // and degrade to the prior good cache — never an uncaught throw.
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const badSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ models: 'not-an-array' }), {
        status: 200,
      }),
    );
    let refreshError: unknown;
    try {
      await service.refreshOllamaCache();
    } catch (e) {
      refreshError = e;
    } finally {
      badSpy.mockRestore();
    }

    expect(refreshError).toBeUndefined();
    const after = await service.getCatalog();
    const ollama = after.providers.find(
      (p) => p.provider === EvalProviderENUM.OLLAMA,
    )!;
    expect(ollama.models.map((m) => m.modelId)).toEqual(['qwen3:latest']);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Ollama /api/tags response failed validation'),
    );
    warnSpy.mockRestore();
  });

  it('does not cache an empty Ollama model list so newly pulled models appear immediately', async () => {
    const dbUrl = 'http://8.8.8.8:11434';
    const service = new CatalogService(
      makeSettings({ ollamaBaseUrl: dbUrl }),
      makeRatesClient(),
    );

    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ models: [] }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            models: [{ name: 'eriktonon/deepseek-v4.1-flash-1017:latest' }],
          }),
          { status: 200 },
        ),
      );
    try {
      const first = await service.getCatalog();
      const ollamaFirst = first.providers.find(
        (p) => p.provider === EvalProviderENUM.OLLAMA,
      )!;
      expect(ollamaFirst.models).toEqual([]);

      const second = await service.getCatalog();
      const ollamaSecond = second.providers.find(
        (p) => p.provider === EvalProviderENUM.OLLAMA,
      )!;
      expect(ollamaSecond.models.map((m) => m.modelId)).toEqual([
        'eriktonon/deepseek-v4.1-flash-1017:latest',
      ]);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
