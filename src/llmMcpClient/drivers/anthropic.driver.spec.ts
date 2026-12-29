import nock from 'nock';
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicDriver } from './anthropic.driver.js';

describe('AnthropicDriver', () => {
  beforeAll(() => nock.disableNetConnect());
  afterAll(() => nock.enableNetConnect());
  afterEach(() => nock.cleanAll());

  const driver = new AnthropicDriver();

  const baseOpts = {
    systemPrompt: 'You are a billing assistant.',
    userPrompt: 'Bill Acme $100',
    tools: [
      {
        name: 'create_invoice',
        description: 'Create an invoice',
        inputSchema: {
          type: 'object',
          properties: { customer_name: { type: 'string' } },
        },
      },
    ],
    modelId: 'claude-opus-5-6',
    timeoutMs: 5000,
    forceToolUse: 'ANY' as const,
    abortSignal: new AbortController().signal,
    apiKey: 'test-key',
  };

  it('extracts a single tool call + token usage from a happy-path response', async () => {
    nock('https://api.anthropic.com')
      .post('/v1/messages')
      .reply(200, {
        content: [
          {
            type: 'tool_use',
            id: 'tu_1',
            name: 'create_invoice',
            input: { customer_name: 'Acme' },
          },
        ],
        usage: {
          input_tokens: 120,
          output_tokens: 35,
          cache_read_input_tokens: 100,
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
    expect(result.tokens).toEqual({ in: 120, out: 35, cached: 100 });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('returns empty toolCalls + textContent when model only returns text', async () => {
    nock('https://api.anthropic.com')
      .post('/v1/messages')
      .reply(200, {
        content: [{ type: 'text', text: 'I refuse to call any tool.' }],
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    const result = await driver.invoke(baseOpts);
    expect(result.toolCalls).toEqual([]);
    expect(result.textContent).toBe('I refuse to call any tool.');
  });

  // eval-svc-03-F4: textContent must survive a Zod schema mismatch the same way
  // toolCalls already do — both are read from the untyped `raw` body, not from
  // the parsed `r` (which is null on mismatch). Here `usage.input_tokens` is a
  // string, so AnthropicResponseSchema fails and `r` is null; the raw body still
  // carries a text block AND a tool_use block, both of which must come through.
  it('keeps textContent and toolCalls from raw when the response trips the Zod schema (eval-svc-03-F4)', async () => {
    nock('https://api.anthropic.com')
      .post('/v1/messages')
      .reply(200, {
        content: [
          { type: 'text', text: 'Here is the invoice.' },
          {
            type: 'tool_use',
            id: 'tu_2',
            name: 'create_invoice',
            input: { customer_name: 'Acme' },
          },
        ],
        // A string where the schema expects a number → whole parse fails → r=null.
        usage: { input_tokens: 'not-a-number', output_tokens: 35 },
      });

    const result = await driver.invoke(baseOpts);
    expect(result.textContent).toBe('Here is the invoice.');
    expect(result.toolCalls).toEqual([
      {
        name: 'create_invoice',
        args: { customer_name: 'Acme' },
        malformed: false,
      },
    ]);
    // M11 loud-fail-to-zero: a schema mismatch zeroes tokens on purpose — the
    // F4 fix intentionally does NOT recover tokens from raw.
    expect(result.tokens).toMatchObject({ in: 0, out: 0 });
  });

  it('throws PROVIDER_RATE_LIMIT on 429', async () => {
    nock('https://api.anthropic.com')
      .post('/v1/messages')
      .reply(429, { error: { message: 'rate' } });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_RATE_LIMIT',
    });
  });

  it('throws PROVIDER_AUTH_FAIL on 401', async () => {
    nock('https://api.anthropic.com')
      .post('/v1/messages')
      .reply(401, { error: { message: 'auth' } });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_FAIL',
    });
  });

  it('throws PROVIDER_5XX on 503', async () => {
    nock('https://api.anthropic.com')
      .post('/v1/messages')
      .reply(503, { error: { message: 'down' } });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_5XX',
    });
  });

  it('throws PROVIDER_AUTH_FAIL when apiKey is missing', async () => {
    await expect(
      driver.invoke({ ...baseOpts, apiKey: undefined }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_AUTH_FAIL',
    });
  });

  // eval-svc-02-F1: 400 and 404 were previously falling through to the
  // PROVIDER_5XX catch-all and being retried by the cell loop, wasting paid
  // Anthropic quota. They must be classified as PROVIDER_BAD_REQUEST (not
  // retriable) to mirror the Ollama driver's behavior.
  it('throws PROVIDER_BAD_REQUEST on 400 (bad request — eval-svc-02-F1)', async () => {
    nock('https://api.anthropic.com')
      .post('/v1/messages')
      .reply(400, { error: { message: 'bad request' } });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_BAD_REQUEST',
    });
  });

  it('throws PROVIDER_BAD_REQUEST on 404 (model-not-found — eval-svc-02-F1)', async () => {
    nock('https://api.anthropic.com')
      .post('/v1/messages')
      .reply(404, { error: { message: 'model not found' } });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_BAD_REQUEST',
    });
  });

  it('maps a refused connection to CONNECTION_REFUSED (RW-POLISH-eval-2)', async () => {
    // The SDK's own fetch rejects with a raw TypeError carrying the errno
    // under `.cause` (Node fetch behavior), then wraps THAT into its own
    // `APIConnectionError` before rethrowing (client.js: `throw new
    // Errors.APIConnectionError({ cause: response })`) — mapAnthropicError
    // must walk two `.cause` levels to find the errno, not one (contrast
    // ollama.driver.ts, which catches the raw fetch rejection directly).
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

  // eval-svc-03-F3: mapAnthropicError classifies the SDK's own abort/timeout
  // error CLASSES (not message text) as PROVIDER_TIMEOUT. nock cannot express a
  // pre-body stream timeout, so — mirroring the gemini/ollama timeout specs —
  // we fabricate the SDK error directly. The driver builds its own Anthropic
  // client internally, so we intercept at the shared Messages.prototype.create
  // (the driver's client uses the same prototype). The fabricated errors carry
  // name 'Error' and no `.cause`, so isTimeoutAbort() does NOT match them — only
  // the `instanceof` branch can, which is what this proves (and what the
  // mutation-verify breaks).
  const messagesProto = Object.getPrototypeOf(
    new Anthropic({ apiKey: 'test-key', maxRetries: 0 }).messages,
  ) as { create: (...args: unknown[]) => Promise<unknown> };

  it.each([
    [
      'APIConnectionTimeoutError (wall-clock timeout)',
      () => new Anthropic.APIConnectionTimeoutError(),
    ],
    [
      'APIUserAbortError (aborted request)',
      () => new Anthropic.APIUserAbortError(),
    ],
  ])(
    'maps a %s from the SDK to PROVIDER_TIMEOUT (eval-svc-03-F3)',
    async (_label, makeError) => {
      const createSpy = jest
        .spyOn(messagesProto, 'create')
        .mockRejectedValue(makeError());
      try {
        await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
          name: 'DriverError',
          code: 'PROVIDER_TIMEOUT',
        });
      } finally {
        createSpy.mockRestore();
      }
    },
  );

  // Phase B: map the Messages API stop_reason to a normalized finishReason.
  it.each([
    ['end_turn', 'stop'],
    ['stop_sequence', 'stop'],
    ['tool_use', 'tool_use'],
    ['max_tokens', 'length'],
    ['model_context_window_exceeded', 'length'],
    ['refusal', 'refusal'],
    ['pause_turn', 'other'],
  ])('maps stop_reason %s to finishReason %s', async (stopReason, expected) => {
    nock('https://api.anthropic.com')
      .post('/v1/messages')
      .reply(200, {
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        stop_reason: stopReason,
      });
    const result = await driver.invoke(baseOpts);
    expect(result.finishReason).toBe(expected);
  });

  it('defaults finishReason to other when stop_reason is absent', async () => {
    nock('https://api.anthropic.com')
      .post('/v1/messages')
      .reply(200, {
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    const result = await driver.invoke(baseOpts);
    expect(result.finishReason).toBe('other');
  });

  describe('request shape (API version 2026-10-21)', () => {
    function captureRequest(): {
      body: () => Record<string, unknown>;
      headers: () => Record<string, unknown>;
    } {
      let captured: Record<string, unknown> = {};
      let headers: Record<string, unknown> = {};
      nock('https://api.anthropic.com')
        .post('/v1/messages', (b: Record<string, unknown>) => {
          captured = b;
          return true;
        })
        .reply(200, (request: Request) => {
          headers = Object.fromEntries(request.headers);
          return {
            content: [{ type: 'text', text: 'hi' }],
            usage: { input_tokens: 1, output_tokens: 1 },
          };
        });
      return { body: () => captured, headers: () => headers };
    }

    it('sends API version 2026-10-21 and the key as a bearer token', async () => {
      const { headers } = captureRequest();
      await driver.invoke(baseOpts);
      expect(String(headers()['anthropic-version'])).toBe('2026-10-21');
      expect(String(headers()['authorization'])).toBe('Bearer test-key');
      expect(headers()).not.toHaveProperty('x-api-key');
    });

    // This API version returns a 400 for a sampling parameter on every model,
    // the older ones included; the judge still asks for temperature 0.
    it.each(['claude-opus-5-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'])(
      'never sends temperature (%s)',
      async (modelId) => {
        const { body } = captureRequest();
        await driver.invoke({ ...baseOpts, modelId, temperature: 0 });
        expect(body().model).toBe(modelId);
        expect(body()).not.toHaveProperty('temperature');
      },
    );

    // Opus and Sonnet from 5.5 and Fable from 5.1 return a 400 for a forced
    // tool, so the driver asks for the call in the system prompt instead.
    it('asks for a tool call instead of forcing it on claude-opus-5-6', async () => {
      const { body } = captureRequest();
      await driver.invoke({ ...baseOpts, modelId: 'claude-opus-5-6' });
      expect(body().tool_choice).toEqual({ type: 'auto' });
      expect(body().system).toContain(baseOpts.systemPrompt);
      expect(body().system).toContain('calling one of the provided tools');
      expect(body().max_tokens).toBe(16_000);
    });

    it('forces the tool on claude-haiku-5-5', async () => {
      const { body } = captureRequest();
      await driver.invoke({ ...baseOpts, modelId: 'claude-haiku-5-5' });
      expect(body().tool_choice).toEqual({ type: 'any' });
      expect(body().system).toBe(baseOpts.systemPrompt);
    });

    it('leaves the system prompt alone when a tool call is optional', async () => {
      const { body } = captureRequest();
      await driver.invoke({
        ...baseOpts,
        modelId: 'claude-opus-5-6',
        forceToolUse: 'AUTO',
      });
      expect(body().tool_choice).toEqual({ type: 'auto' });
      expect(body().system).toBe(baseOpts.systemPrompt);
    });

    it('passes normalized output_config json_schema when outputSchema is provided and tools is empty', async () => {
      const { body } = captureRequest();
      await driver.invoke({
        ...baseOpts,
        tools: [],
        outputSchema: {
          type: 'object',
          properties: { customer: { type: 'string' } },
          required: ['customer'],
        },
      });
      expect(body().output_config).toEqual({
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: { customer: { type: 'string' } },
            required: ['customer'],
            additionalProperties: false,
          },
        },
      });
    });

    it('keeps text-only message content string when images are omitted or empty', async () => {
      const { body } = captureRequest();
      await driver.invoke({ ...baseOpts, images: [] });
      expect(body().messages).toEqual([
        { role: 'user', content: baseOpts.userPrompt },
      ]);
    });

    it('maps images to Anthropic base64 image blocks before text block', async () => {
      const { body } = captureRequest();
      await driver.invoke({
        ...baseOpts,
        images: [{ mimeType: 'image/webp', dataBase64: 'ZGVm' }],
      });
      expect(body().messages).toEqual([
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/webp',
                data: 'ZGVm',
              },
            },
            { type: 'text', text: baseOpts.userPrompt },
          ],
        },
      ]);
    });
  });
});
