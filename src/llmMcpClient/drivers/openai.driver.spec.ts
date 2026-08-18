import nock from 'nock';
import { OpenAIDriver } from './openai.driver.js';

describe('OpenAIDriver', () => {
  beforeAll(() => nock.disableNetConnect());
  afterAll(() => nock.enableNetConnect());
  afterEach(() => nock.cleanAll());

  const driver = new OpenAIDriver();

  const baseOpts = {
    systemPrompt: 'sys',
    userPrompt: 'user',
    tools: [
      {
        name: 'create_invoice',
        description: 'd',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    modelId: 'gpt-5o',
    timeoutMs: 5000,
    forceToolUse: 'ANY' as const,
    abortSignal: new AbortController().signal,
    apiKey: 'test-key',
  };

  it('extracts function_call from Responses API output', async () => {
    nock('https://api.openai.com')
      .post('/v1/responses')
      .reply(200, {
        output: [
          {
            type: 'function_call',
            name: 'create_invoice',
            arguments: '{"customer_name":"Acme"}',
          },
        ],
        usage: {
          input_tokens: 80,
          output_tokens: 20,
          input_tokens_details: { cached_tokens: 60 },
        },
      });

    const result = await driver.invoke(baseOpts);
    expect(result.toolCalls).toEqual([
      {
        name: 'create_invoice',
        args: { customer_name: 'Acme' },
        malformed: false,
      },
    ]);
    expect(result.tokens).toEqual({ in: 80, out: 20, cached: 60 });
  });

  it('throws PROVIDER_RATE_LIMIT on 429', async () => {
    nock('https://api.openai.com').post('/v1/responses').reply(429, {});
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_RATE_LIMIT',
    });
  });

  it('throws PROVIDER_AUTH_FAIL on 401', async () => {
    nock('https://api.openai.com').post('/v1/responses').reply(401, {});
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_FAIL',
    });
  });

  it('throws PROVIDER_5XX on 502', async () => {
    nock('https://api.openai.com').post('/v1/responses').reply(502, {});
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_5XX',
    });
  });

  it('throws PROVIDER_AUTH_FAIL when apiKey missing', async () => {
    await expect(
      driver.invoke({ ...baseOpts, apiKey: undefined }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_FAIL',
    });
  });

  it('maps a refused connection to CONNECTION_REFUSED (RW-POLISH-eval-2)', async () => {
    // Same wrapping shape as the Anthropic SDK (shared Stainless codegen):
    // the SDK's fetch rejects with a raw TypeError carrying the errno under
    // `.cause`, then wraps THAT into its own `APIConnectionError` before
    // rethrowing — mapOpenAIError must walk two `.cause` levels.
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
          code: 'ECONNREFUSED',
        }),
      }),
    );
    try {
      await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
        code: 'CONNECTION_REFUSED',
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
