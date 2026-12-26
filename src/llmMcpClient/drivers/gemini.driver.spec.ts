import nock from 'nock';
import { GeminiDriver } from './gemini.driver.js';

describe('GeminiDriver', () => {
  beforeAll(() => nock.disableNetConnect());
  afterAll(() => nock.enableNetConnect());
  afterEach(() => nock.cleanAll());

  const driver = new GeminiDriver();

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
    modelId: 'gemini-2-pro',
    timeoutMs: 5000,
    forceToolUse: 'ANY' as const,
    abortSignal: new AbortController().signal,
    apiKey: 'test-key',
  };

  it('extracts functionCall and token usage from Gemini response', async () => {
    nock('https://generativelanguage.googleapis.com')
      .post(/\/v1beta\/models\/gemini-2-pro:generateContent.*/)
      .reply(200, {
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: {
                    name: 'create_invoice',
                    args: { customer_name: 'Acme' },
                  },
                },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 60,
          candidatesTokenCount: 15,
          cachedContentTokenCount: 40,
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
    expect(result.tokens).toEqual({ in: 60, out: 15, cached: 40 });
  });

  it('throws PROVIDER_RATE_LIMIT on 429', async () => {
    nock('https://generativelanguage.googleapis.com')
      .post(/.*/)
      .reply(429, { error: { message: 'rate' } });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_RATE_LIMIT',
    });
  });

  it('throws PROVIDER_AUTH_FAIL on 401/403', async () => {
    nock('https://generativelanguage.googleapis.com')
      .post(/.*/)
      .reply(403, { error: { message: 'auth' } });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_FAIL',
    });
  });

  it('throws PROVIDER_AUTH_FAIL when apiKey missing', async () => {
    await expect(
      driver.invoke({ ...baseOpts, apiKey: undefined }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_FAIL',
    });
  });

  it('maps non-auth/non-429 4xx statuses to PROVIDER_BAD_REQUEST', async () => {
    nock('https://generativelanguage.googleapis.com')
      .post(/.*/)
      .reply(404, { error: { message: 'model not found' } });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_BAD_REQUEST',
    });
  });

  it.each([
    [new Error('429 rate limit exceeded'), 'PROVIDER_RATE_LIMIT'],
    [new Error('invalid API key provided'), 'PROVIDER_AUTH_FAIL'],
    [new Error('400 bad request payload'), 'PROVIDER_BAD_REQUEST'],
    [new Error('upstream 502 error'), 'PROVIDER_5XX'],
    [new Error('request timeout reached'), 'PROVIDER_TIMEOUT'],
    [new Error('something completely unexpected'), 'PROVIDER_5XX'],
    [
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
      'PROVIDER_TIMEOUT',
    ],
  ])('maps statusless error %s to %s', async (err, expectedCode) => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(err);
    try {
      await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
        code: expectedCode,
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('maps a refused connection to CONNECTION_REFUSED (RW-POLISH-eval-2)', async () => {
    // @google/genai's apiCall() calls the global fetch directly with no
    // SDK-level wrapping (no retryOptions configured) — the raw fetch
    // rejection propagates as-is, same one-level `.cause` shape as
    // ollama.driver.ts.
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

  // Phase B: map the per-candidate finishReason to a normalized finishReason.
  it.each([
    ['STOP', 'stop'],
    ['MAX_TOKENS', 'length'],
    ['SAFETY', 'refusal'],
    ['RECITATION', 'refusal'],
    ['OTHER', 'other'],
  ])('maps candidate finishReason %s to %s', async (raw, expected) => {
    nock('https://generativelanguage.googleapis.com')
      .post(/generateContent/)
      .reply(200, {
        candidates: [
          { content: { parts: [{ text: 'hi' }] }, finishReason: raw },
        ],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      });
    expect((await driver.invoke(baseOpts)).finishReason).toBe(expected);
  });

  it('counts thinking as output and reports a blocked prompt as a refusal', async () => {
    nock('https://generativelanguage.googleapis.com')
      .post(/generateContent/)
      .reply(200, {
        promptFeedback: { blockReason: 'SAFETY' },
        usageMetadata: {
          promptTokenCount: 1,
          candidatesTokenCount: 2,
          thoughtsTokenCount: 5,
        },
      });
    const result = await driver.invoke(baseOpts);
    expect(result.finishReason).toBe('refusal');
    expect(result.tokens).toMatchObject({ in: 1, out: 7 });
  });

  it('defaults finishReason to other when absent', async () => {
    nock('https://generativelanguage.googleapis.com')
      .post(/generateContent/)
      .reply(200, {
        candidates: [{ content: { parts: [{ text: 'hi' }] } }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      });
    expect((await driver.invoke(baseOpts)).finishReason).toBe('other');
  });

  // Phase A: thinking models (2.5 Flash/Pro) and the Gemini 3.x suite deprecate
  // temperature/top_p/top_k (3.x 400s on them) — the driver must omit
  // temperature. Gemini 2.0/1.5 still receive it.
  describe('temperature gate for thinking models (Phase A)', () => {
    function captureBody(): { body: () => string } {
      let captured: unknown = {};
      nock('https://generativelanguage.googleapis.com')
        .post(/generateContent/, (b: unknown) => {
          captured = b;
          return true;
        })
        .reply(200, {
          candidates: [{ content: { parts: [{ text: 'hi' }] } }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
        });
      // Stringify so the assertion is robust to where the SDK nests temperature
      // (it maps config.temperature to generationConfig.temperature on the wire).
      return { body: () => JSON.stringify(captured) };
    }

    it('omits temperature for a thinking model (gemini-4-hydrogen) even when set', async () => {
      const { body } = captureBody();
      await driver.invoke({
        ...baseOpts,
        modelId: 'gemini-4-hydrogen',
        temperature: 0,
      });
      expect(body()).not.toContain('"temperature"');
    });

    it('includes temperature for a non-thinking model (gemini-2.0-flash)', async () => {
      const { body } = captureBody();
      await driver.invoke({
        ...baseOpts,
        modelId: 'gemini-2.0-flash',
        temperature: 0,
      });
      expect(body()).toContain('"temperature"');
    });
  });

  describe('responseFormat json mode', () => {
    function captureBody(): { body: () => Record<string, unknown> } {
      let captured: Record<string, unknown> = {};
      nock('https://generativelanguage.googleapis.com')
        .post(/generateContent/, (b: unknown) => {
          captured = b as Record<string, unknown>;
          return true;
        })
        .reply(200, {
          candidates: [{ content: { parts: [{ text: '{}' }] } }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
        });
      return { body: () => captured };
    }

    it('passes responseMimeType application/json when responseFormat is json and tools is empty', async () => {
      const { body } = captureBody();
      await driver.invoke({
        ...baseOpts,
        tools: [],
        responseFormat: 'json',
      });
      expect(body().generationConfig).toMatchObject({
        responseMimeType: 'application/json',
      });
    });

    it('does not pass responseMimeType when tools are present even if responseFormat is json', async () => {
      const { body } = captureBody();
      await driver.invoke({
        ...baseOpts,
        responseFormat: 'json',
      });
      expect(
        (body().generationConfig as Record<string, unknown> | undefined)
          ?.responseMimeType,
      ).toBeUndefined();
    });

    it('does not pass responseMimeType when responseFormat is omitted', async () => {
      const { body } = captureBody();
      await driver.invoke({
        ...baseOpts,
        tools: [],
      });
      expect(
        (body().generationConfig as Record<string, unknown> | undefined)
          ?.responseMimeType,
      ).toBeUndefined();
    });

    it('passes responseMimeType application/json while still omitting temperature on thinking models', async () => {
      const { body } = captureBody();
      await driver.invoke({
        ...baseOpts,
        modelId: 'gemini-4-hydrogen',
        tools: [],
        responseFormat: 'json',
        temperature: 0,
        seed: 1,
      });
      const genCfg = body().generationConfig as Record<string, unknown>;
      expect(genCfg.responseMimeType).toBe('application/json');
      expect(genCfg.seed).toBe(1);
      expect(genCfg.temperature).toBeUndefined();
    });

    it('passes responseJsonSchema when outputSchema is provided and tools is empty', async () => {
      const { body } = captureBody();
      const schema = {
        type: 'object',
        properties: { customer: { type: 'string' } },
        required: ['customer'],
      };
      await driver.invoke({
        ...baseOpts,
        tools: [],
        responseFormat: 'json',
        outputSchema: schema,
      });
      const genCfg = body().generationConfig as Record<string, unknown>;
      expect(genCfg.responseMimeType).toBe('application/json');
      expect(genCfg.responseJsonSchema).toEqual(schema);
    });

    it('keeps text-only parts shape when images are omitted or empty', async () => {
      const { body } = captureBody();
      await driver.invoke({ ...baseOpts, images: [] });
      expect(body().contents).toEqual([
        { role: 'user', parts: [{ text: baseOpts.userPrompt }] },
      ]);
    });

    it('maps images to Gemini inlineData parts before text part', async () => {
      const { body } = captureBody();
      await driver.invoke({
        ...baseOpts,
        images: [{ mimeType: 'image/jpeg', dataBase64: 'aGVsbG8=' }],
      });
      expect(body().contents).toEqual([
        {
          role: 'user',
          parts: [
            {
              inlineData: {
                mimeType: 'image/jpeg',
                data: 'aGVsbG8=',
              },
            },
            { text: baseOpts.userPrompt },
          ],
        },
      ]);
    });
  });
});
