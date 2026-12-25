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

  // Phase B: Responses API uses status + incomplete_details.reason (NOT the
  // Chat-Completions finish_reason) — map those to a normalized finishReason.
  it('maps incomplete_details max_output_tokens to length', async () => {
    nock('https://api.openai.com')
      .post('/v1/responses')
      .reply(200, {
        output: [],
        output_text: 'partial',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
      });
    expect((await driver.invoke(baseOpts)).finishReason).toBe('length');
  });

  it('maps incomplete_details content_filter to refusal', async () => {
    nock('https://api.openai.com')
      .post('/v1/responses')
      .reply(200, {
        output: [],
        status: 'incomplete',
        incomplete_details: { reason: 'content_filter' },
      });
    expect((await driver.invoke(baseOpts)).finishReason).toBe('refusal');
  });

  it('maps a completed response with no tool call to stop', async () => {
    nock('https://api.openai.com')
      .post('/v1/responses')
      .reply(200, { output: [], output_text: 'done', status: 'completed' });
    expect((await driver.invoke(baseOpts)).finishReason).toBe('stop');
  });

  it('maps a completed response with a function_call to tool_use', async () => {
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
        status: 'completed',
      });
    expect((await driver.invoke(baseOpts)).finishReason).toBe('tool_use');
  });

  it('maps a refusal in a completed message to refusal', async () => {
    nock('https://api.openai.com')
      .post('/v1/responses')
      .reply(200, {
        status: 'completed',
        output: [
          {
            type: 'message',
            content: [{ type: 'refusal', refusal: 'No.' }],
          },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    expect((await driver.invoke(baseOpts)).finishReason).toBe('refusal');
  });

  it('defaults finishReason to other when status is absent', async () => {
    nock('https://api.openai.com')
      .post('/v1/responses')
      .reply(200, { output: [], output_text: 'x' });
    expect((await driver.invoke(baseOpts)).finishReason).toBe('other');
  });

  // Phase A: reasoning models (o-series, GPT-5 reasoning family) reject a
  // non-default temperature — the driver must omit it. Chat models keep it.
  describe('temperature gate for reasoning models (Phase A)', () => {
    function captureBody(): { body: () => Record<string, unknown> } {
      let captured: Record<string, unknown> = {};
      nock('https://api.openai.com')
        .post('/v1/responses', (b: Record<string, unknown>) => {
          captured = b;
          return true;
        })
        .reply(200, { output: [], output_text: 'done', status: 'completed' });
      return { body: () => captured };
    }

    it('omits temperature for a reasoning model (gpt-6.1-terra) even when set', async () => {
      const { body } = captureBody();
      await driver.invoke({
        ...baseOpts,
        modelId: 'gpt-6.1-terra',
        temperature: 0,
      });
      expect(body()).not.toHaveProperty('temperature');
    });

    it('omits temperature for an o-series model (o3-mini)', async () => {
      const { body } = captureBody();
      await driver.invoke({ ...baseOpts, modelId: 'o3-mini', temperature: 0 });
      expect(body()).not.toHaveProperty('temperature');
    });

    it('includes temperature for a chat model (gpt-4.1)', async () => {
      const { body } = captureBody();
      await driver.invoke({ ...baseOpts, modelId: 'gpt-4.1', temperature: 0 });
      expect(body()).toMatchObject({ temperature: 0 });
    });

    it('passes text.format json_schema with strict=true when outputSchema is strict and tools is empty', async () => {
      const { body } = captureBody();
      const schema = {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
        additionalProperties: false,
      };
      await driver.invoke({
        ...baseOpts,
        tools: [],
        outputSchema: schema,
      });
      expect(body().text).toEqual({
        format: {
          type: 'json_schema',
          name: 'eval_output',
          schema,
          strict: true,
        },
      });
    });

    it('keeps text-only input string when images are omitted or empty', async () => {
      const { body } = captureBody();
      await driver.invoke({ ...baseOpts, images: [] });
      expect(body().input).toBe(baseOpts.userPrompt);
    });

    it('maps images to Responses API input_image blocks', async () => {
      const { body } = captureBody();
      await driver.invoke({
        ...baseOpts,
        images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }],
      });
      expect(body().input).toEqual([
        {
          role: 'user',
          content: [
            { type: 'input_text', text: baseOpts.userPrompt },
            {
              type: 'input_image',
              image_url: 'data:image/png;base64,YWJj',
              detail: 'auto',
            },
          ],
        },
      ]);
    });
  });
});
