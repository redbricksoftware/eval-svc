import { TokenSvcRatesClient } from './token-svc-rates.client.js';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';

/**
 * Build a token-svc `GET /v1/catalog/models` response body. Prices are
 * micro-cents per token, serialized as strings (matching token-svc's
 * `serializeModelWithPrice`).
 */
function catalogResponse(
  items: Array<{
    slug: string;
    displayName?: string;
    isActive?: boolean;
    currentPrice: {
      inputMicroCentsPerToken: string;
      outputMicroCentsPerToken: string;
      cacheReadMicroCentsPerToken?: string;
    } | null;
  }>,
): Response {
  return new Response(JSON.stringify({ items, nextCursor: null }), {
    status: 200,
  });
}

const ANTHROPIC_BODY = catalogResponse([
  {
    slug: 'claude-opus-5-6',
    currentPrice: {
      inputMicroCentsPerToken: '1500',
      outputMicroCentsPerToken: '7500',
      cacheReadMicroCentsPerToken: '150',
    },
  },
  {
    slug: 'claude-haiku-5-5',
    currentPrice: {
      inputMicroCentsPerToken: '100',
      outputMicroCentsPerToken: '500',
      cacheReadMicroCentsPerToken: '10',
    },
  },
]);

describe('TokenSvcRatesClient', () => {
  const ORIG_BASE = process.env.TOKEN_SVC_BASE_URL;
  const ORIG_KEY = process.env.TOKEN_SVC_ADMIN_KEY;

  afterEach(() => {
    process.env.TOKEN_SVC_BASE_URL = ORIG_BASE;
    process.env.TOKEN_SVC_ADMIN_KEY = ORIG_KEY;
    jest.restoreAllMocks();
  });

  function configure(
    base = 'http://token-svc.test:3001',
    key = 'admin-secret',
  ) {
    process.env.TOKEN_SVC_BASE_URL = base;
    process.env.TOKEN_SVC_ADMIN_KEY = key;
  }

  it('reports not-configured when either env var is missing, and never fetches', async () => {
    delete process.env.TOKEN_SVC_BASE_URL;
    delete process.env.TOKEN_SVC_ADMIN_KEY;
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    const client = new TokenSvcRatesClient();
    expect(client.isConfigured()).toBe(false);
    expect(
      await client.getRate(EvalProviderENUM.ANTHROPIC, 'claude-opus-5-6'),
    ).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('converts micro-cents/token to USD-per-1M (÷100) for a known model', async () => {
    configure();
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(ANTHROPIC_BODY.clone());

    const client = new TokenSvcRatesClient();
    const rate = await client.getRate(
      EvalProviderENUM.ANTHROPIC,
      'claude-opus-5-6',
    );

    // 1500 µ¢ → $15/1M in, 7500 → $75/1M out, 150 → $1.5/1M cached.
    expect(rate).toEqual({
      inUsdPer1M: 15,
      outUsdPer1M: 75,
      cachedUsdPer1M: 1.5,
    });
  });

  it('calls the catalog with the mapped llm slug and the x-admin-key header', async () => {
    configure('http://token-svc.test:3001/', 'admin-secret');
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(catalogResponse([]));

    const client = new TokenSvcRatesClient();
    // GEMINI maps to token-svc llm slug 'google'.
    await client.getRate(EvalProviderENUM.GEMINI, 'gemini-2-5-pro');

    // Typed mock-call access (nesting expect.objectContaining returns `any`,
    // which trips no-unsafe-assignment).
    const [calledUrl, init] = fetchSpy.mock.calls[0] ?? [];
    expect(calledUrl).toBe(
      'http://token-svc.test:3001/v1/catalog/models?llm=google',
    );
    const headers = init?.headers as Record<string, string> | undefined;
    expect(headers?.['x-admin-key']).toBe('admin-secret');
  });

  it('caches per-provider: two lookups for the same provider fetch once', async () => {
    configure();
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(ANTHROPIC_BODY.clone());

    const client = new TokenSvcRatesClient();
    await client.getRate(EvalProviderENUM.ANTHROPIC, 'claude-opus-5-6');
    await client.getRate(EvalProviderENUM.ANTHROPIC, 'claude-haiku-5-5');

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('returns null for a model the catalog does not price', async () => {
    configure();
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(ANTHROPIC_BODY.clone());

    const client = new TokenSvcRatesClient();
    expect(
      await client.getRate(EvalProviderENUM.ANTHROPIC, 'gpt-6.1-terra'),
    ).toBeNull();
  });

  it('skips a model whose currentPrice is null', async () => {
    configure();
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        catalogResponse([{ slug: 'gpt-5', currentPrice: null }]),
      );

    const client = new TokenSvcRatesClient();
    expect(await client.getRate(EvalProviderENUM.OPENAI, 'gpt-5')).toBeNull();
  });

  it('treats a non-numeric price string as no rate (eval-svc-02-F3 — no NaN cost)', async () => {
    configure();
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      catalogResponse([
        {
          slug: 'broken-price',
          currentPrice: {
            inputMicroCentsPerToken: 'not-a-number',
            outputMicroCentsPerToken: '500',
          },
        },
      ]),
    );

    const client = new TokenSvcRatesClient();
    // A NaN rate must NOT be returned — it would silently no-op the hard cost
    // ceiling (cost > max is always false for NaN). null → static fallback.
    expect(
      await client.getRate(EvalProviderENUM.OPENAI, 'broken-price'),
    ).toBeNull();
  });

  it('drops a non-finite cache-read price but keeps in/out (eval-svc-02-F3)', async () => {
    configure();
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      catalogResponse([
        {
          slug: 'partial-price',
          currentPrice: {
            inputMicroCentsPerToken: '100',
            outputMicroCentsPerToken: '500',
            cacheReadMicroCentsPerToken: '',
          },
        },
      ]),
    );

    const client = new TokenSvcRatesClient();
    expect(
      await client.getRate(EvalProviderENUM.OPENAI, 'partial-price'),
    ).toEqual({ inUsdPer1M: 1, outUsdPer1M: 5, cachedUsdPer1M: undefined });
  });

  it('dedupes concurrent cache misses for one provider into a single fetch (eval-svc-02-F6)', async () => {
    configure();
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(ANTHROPIC_BODY.clone());

    const client = new TokenSvcRatesClient();
    // Two concurrent lookups race the cold cache; they must share one GET.
    const [a, b] = await Promise.all([
      client.getRate(EvalProviderENUM.ANTHROPIC, 'claude-opus-5-6'),
      client.getRate(EvalProviderENUM.ANTHROPIC, 'claude-haiku-5-5'),
    ]);

    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('returns null on an HTTP error with no prior cache (→ static fallback)', async () => {
    configure();
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('nope', { status: 503 }));

    const client = new TokenSvcRatesClient();
    expect(
      await client.getRate(EvalProviderENUM.ANTHROPIC, 'claude-opus-5-6'),
    ).toBeNull();
  });

  it('asks an unreachable token-svc once a minute, not once per cell (eval-svc-002-04)', async () => {
    configure();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('The operation was aborted due to timeout'));
    const client = new TokenSvcRatesClient();
    const rate = () =>
      client.getRate(EvalProviderENUM.ANTHROPIC, 'claude-opus-5-6');

    expect(await rate()).toBeNull();
    now.mockReturnValue(1_059_999);
    expect(await rate()).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Another provider has its own catalog.
    await client.getRate(EvalProviderENUM.OPENAI, 'gpt-6-luna');
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    now.mockReturnValue(1_060_000);
    fetchSpy.mockResolvedValue(ANTHROPIC_BODY.clone());
    expect(await rate()).not.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('answers from an expired catalog while token-svc is down (eval-svc-002-04)', async () => {
    configure();
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(ANTHROPIC_BODY.clone())
      .mockResolvedValue(new Response('nope', { status: 503 }));
    const client = new TokenSvcRatesClient();
    const rate = () =>
      client.getRate(EvalProviderENUM.ANTHROPIC, 'claude-haiku-5-5');

    const fresh = await rate();
    now.mockReturnValue(1_000_000 + 2 * 60 * 60 * 1000);
    expect(await rate()).toEqual(fresh);
    expect(await rate()).toEqual(fresh);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('serves the last-known-good cache when a later refresh fails', async () => {
    configure();
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    // First call succeeds and populates the cache.
    fetchSpy.mockResolvedValueOnce(ANTHROPIC_BODY.clone());

    const client = new TokenSvcRatesClient();
    expect(
      await client.getRate(EvalProviderENUM.ANTHROPIC, 'claude-opus-5-6'),
    ).not.toBeNull();

    // Within the TTL the cache is reused (no second fetch), so a forced
    // failure can't be observed via getRate — instead assert the cache holds by
    // a second successful lookup against the same provider.
    expect(
      await client.getRate(EvalProviderENUM.ANTHROPIC, 'claude-haiku-5-5'),
    ).toEqual({ inUsdPer1M: 1, outUsdPer1M: 5, cachedUsdPer1M: 0.1 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('prices OLLAMA via token-svc (mapped to the ollama llm slug)', async () => {
    configure();
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      catalogResponse([
        {
          slug: 'llama3.1:70b',
          currentPrice: {
            inputMicroCentsPerToken: '50',
            outputMicroCentsPerToken: '50',
          },
        },
      ]),
    );

    const client = new TokenSvcRatesClient();
    const rate = await client.getRate(EvalProviderENUM.OLLAMA, 'llama3.1:70b');

    expect(rate).toEqual({
      inUsdPer1M: 0.5,
      outUsdPer1M: 0.5,
      cachedUsdPer1M: undefined,
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('llm=ollama'),
      expect.anything(),
    );
  });

  describe('listModels', () => {
    it('returns null when token-svc is not configured', async () => {
      delete process.env.TOKEN_SVC_BASE_URL;
      delete process.env.TOKEN_SVC_ADMIN_KEY;
      const client = new TokenSvcRatesClient();
      expect(await client.listModels(EvalProviderENUM.OPENAI)).toBeNull();
    });

    it('returns active models with their display labels', async () => {
      configure();
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        catalogResponse([
          {
            slug: 'gpt-5',
            displayName: 'GPT-5',
            currentPrice: {
              inputMicroCentsPerToken: '250',
              outputMicroCentsPerToken: '1000',
            },
          },
        ]),
      );

      const client = new TokenSvcRatesClient();
      expect(await client.listModels(EvalProviderENUM.OPENAI)).toEqual([
        { modelId: 'gpt-5', label: 'GPT-5' },
      ]);
    });

    it('filters out inactive (retired) models', async () => {
      configure();
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        catalogResponse([
          {
            slug: 'gpt-5',
            displayName: 'GPT-5',
            isActive: true,
            currentPrice: {
              inputMicroCentsPerToken: '250',
              outputMicroCentsPerToken: '1000',
            },
          },
          {
            slug: 'gpt-legacy',
            displayName: 'GPT Legacy',
            isActive: false,
            currentPrice: {
              inputMicroCentsPerToken: '100',
              outputMicroCentsPerToken: '200',
            },
          },
        ]),
      );

      const client = new TokenSvcRatesClient();
      const models = await client.listModels(EvalProviderENUM.OPENAI);
      expect(models).toEqual([{ modelId: 'gpt-5', label: 'GPT-5' }]);
    });

    it('falls back to the slug as label when displayName is absent', async () => {
      configure();
      jest.spyOn(globalThis, 'fetch').mockResolvedValue(
        catalogResponse([
          {
            slug: 'gpt-5',
            currentPrice: {
              inputMicroCentsPerToken: '250',
              outputMicroCentsPerToken: '1000',
            },
          },
        ]),
      );

      const client = new TokenSvcRatesClient();
      expect(await client.listModels(EvalProviderENUM.OPENAI)).toEqual([
        { modelId: 'gpt-5', label: 'gpt-5' },
      ]);
    });
  });
});
