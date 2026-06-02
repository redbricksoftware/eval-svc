import nock from 'nock';
import { OllamaDriver } from './ollama.driver.js';

describe('OllamaDriver', () => {
  beforeAll(() => nock.disableNetConnect());
  afterAll(() => nock.enableNetConnect());
  afterEach(() => nock.cleanAll());

  const driver = new OllamaDriver();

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
    modelId: 'llama3.1:8b',
    timeoutMs: 5000,
    forceToolUse: 'ANY' as const,
    abortSignal: new AbortController().signal,
    baseUrl: 'http://localhost:11434',
  };

  // Opts for JSON-eval prose calls (tools: [], forceToolUse: AUTO).
  const proseOpts = {
    ...baseOpts,
    tools: [] as typeof baseOpts.tools,
    forceToolUse: 'AUTO' as const,
  };

  it('rejects with SSRF_BLOCKED before fetching when baseUrl is a metadata IP (prod)', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      // No nock interceptor — the guard must reject before any outbound fetch.
      await expect(
        driver.invoke({ ...baseOpts, baseUrl: 'http://169.254.169.254' }),
      ).rejects.toMatchObject({ code: 'SSRF_BLOCKED' });
    } finally {
      process.env.NODE_ENV = prev;
    }
  });

  it('extracts a tool_calls response and zero tokens (Ollama omits usage)', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(200, {
        choices: [
          {
            message: {
              tool_calls: [
                {
                  id: 'tc_1',
                  type: 'function',
                  function: {
                    name: 'create_invoice',
                    arguments: '{"customer_name":"Acme"}',
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 30, completion_tokens: 8 },
      });
    const result = await driver.invoke(baseOpts);
    expect(result.toolCalls).toEqual([
      {
        name: 'create_invoice',
        args: { customer_name: 'Acme' },
        malformed: false,
      },
    ]);
    expect(result.tokens).toEqual({ in: 30, out: 8 });
  });

  it('returns MODEL_TOOL_UNSUPPORTED when model returns no tool_calls AND no content', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(200, { choices: [{ message: { content: '' } }] });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'MODEL_TOOL_UNSUPPORTED',
    });
  });

  it('returns NO_TOOL_CALL when model returns prose but no tool_calls', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(200, { choices: [{ message: { content: 'I cannot do that.' } }] });
    const result = await driver.invoke(baseOpts);
    expect(result.toolCalls).toEqual([]);
    expect(result.textContent).toBe('I cannot do that.');
  });

  it('rejects with PROVIDER_TIMEOUT when the fetch exceeds timeoutMs (H6 — no wall clock before)', async () => {
    // Spy on global.fetch with a hang-until-aborted implementation so the
    // composed AbortSignal.timeout aborts the in-flight request. (nock's
    // .delay() leaves a pending socket that leaks across suites, so we drive
    // fetch directly here.)
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal) {
            signal.addEventListener('abort', () =>
              reject(signal.reason as Error),
            );
          }
        }),
    );
    try {
      await expect(
        driver.invoke({ ...baseOpts, timeoutMs: 20 }),
      ).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('throws PROVIDER_5XX on 500 and includes the response body (L7)', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(500, { error: 'down' });
    // `message` typed `unknown` so the asymmetric matcher's `any` return assigns
    // safely (a bare cast hits the no-unnecessary-assertion ↔ no-unsafe-assignment
    // catch-22).
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject<{
      code: string;
      message: unknown;
    }>({
      code: 'PROVIDER_5XX',
      message: expect.stringContaining('down'),
    });
  });

  it('buckets a 404 model-not-found as PROVIDER_BAD_REQUEST with the body (L7)', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(404, { error: 'model "ghost:latest" not found' });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject<{
      code: string;
      message: unknown;
    }>({
      // Distinct from MODEL_TOOL_UNSUPPORTED (which is inferred from a 200).
      code: 'PROVIDER_BAD_REQUEST',
      message: expect.stringContaining('not found'),
    });
  });

  it('buckets a 400 bad request as PROVIDER_BAD_REQUEST (L7)', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(400, 'invalid request');
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_BAD_REQUEST',
    });
  });

  it('sends response_format json_object and no tools when tools array is empty (prose/JSON eval path)', async () => {
    let capturedBody: Record<string, unknown> = {};
    nock('http://localhost:11434')
      .post('/v1/chat/completions', (body: Record<string, unknown>) => {
        capturedBody = body;
        return true;
      })
      .reply(200, {
        choices: [{ message: { content: '{"result":42}' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      });
    const result = await driver.invoke(proseOpts);
    expect(capturedBody).toMatchObject({
      response_format: { type: 'json_object' },
    });
    expect(capturedBody).not.toHaveProperty('tools');
    expect(capturedBody).not.toHaveProperty('tool_choice');
    expect(result.textContent).toBe('{"result":42}');
  });

  it('does NOT send response_format when tools are present (tool-use/judge path)', async () => {
    let capturedBody: Record<string, unknown> = {};
    nock('http://localhost:11434')
      .post('/v1/chat/completions', (body: Record<string, unknown>) => {
        capturedBody = body;
        return true;
      })
      .reply(200, {
        choices: [
          {
            message: {
              tool_calls: [
                {
                  id: 'tc_2',
                  type: 'function',
                  function: {
                    name: 'create_invoice',
                    arguments: '{"customer_name":"Beta"}',
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 6 },
      });
    await driver.invoke(baseOpts);
    expect(capturedBody).not.toHaveProperty('response_format');
    expect(capturedBody).toHaveProperty('tools');
    expect(capturedBody).toHaveProperty('tool_choice');
  });
});
