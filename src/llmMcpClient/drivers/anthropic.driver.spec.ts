import nock from 'nock';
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
    modelId: 'claude-opus-4-7',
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
});
