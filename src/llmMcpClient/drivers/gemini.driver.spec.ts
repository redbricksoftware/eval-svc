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
});
