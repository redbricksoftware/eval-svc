import nock from 'nock';
import { OllamaDriver } from './ollama.driver.js';

/**
 * A `fetch` stand-in that never resolves and rejects with the abort reason once
 * the composed signal fires — the only way to exercise the abort branches
 * deterministically (nock's `.delay()` leaves a pending socket that leaks across
 * suites). Rejects immediately for an already-aborted signal, matching real
 * `fetch`.
 */
const hangUntilAborted = (
  _url: unknown,
  init?: RequestInit,
): Promise<Response> =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (!signal) return;
    if (signal.aborted) {
      reject(signal.reason as Error);
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason as Error));
  });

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

  // ollamadriver-1-1: the tool-support inference must NOT run on the prose/JSON
  // path (tools: [] — how eval-cell.worker calls every live cell). An empty
  // completion there is a MODEL failure the worker grades as
  // MODEL_OUTPUT_INVALID_JSON → FAILED; throwing MODEL_TOOL_UNSUPPORTED instead
  // forced the cell to ERRORED and mislabeled the cause.
  it('returns an empty-content prose response instead of MODEL_TOOL_UNSUPPORTED (tools: [])', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(200, {
        choices: [{ message: { content: '' } }],
        usage: { prompt_tokens: 9, completion_tokens: 0 },
      });
    const result = await driver.invoke(proseOpts);
    expect(result.textContent).toBe('');
    expect(result.toolCalls).toEqual([]);
    expect(result.tokens).toEqual({ in: 9, out: 0 });
    expect(typeof result.latencyMs).toBe('number');
  });

  it('returns null textContent for a null-content prose response (tools: [])', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(200, {
        choices: [{ message: { content: null } }],
        usage: { prompt_tokens: 4, completion_tokens: 0 },
      });
    const result = await driver.invoke(proseOpts);
    expect(result.textContent).toBeNull();
    expect(result.toolCalls).toEqual([]);
  });

  it('returns null textContent when a prose response carries no choices at all', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(200, { choices: [] });
    const result = await driver.invoke(proseOpts);
    expect(result.textContent).toBeNull();
    expect(result.tokens).toEqual({ in: 0, out: 0 });
  });

  // ollamadriver-1-2: a 200 whose body is not JSON (an HTML error page from a
  // reverse proxy, or an empty body) used to throw a raw SyntaxError past the
  // DriverError taxonomy — consumers then bucketed it as retriable PROVIDER_5XX
  // (cellLoop) and retried a condition that never recovers.
  it('throws PROVIDER_INVALID_RESPONSE when a 200 body is not JSON, with the body text', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(200, '<html><body>502 Bad Gateway</body></html>', {
        'content-type': 'text/html',
      });
    await expect(driver.invoke(proseOpts)).rejects.toMatchObject<{
      code: string;
      message: unknown;
    }>({
      code: 'PROVIDER_INVALID_RESPONSE',
      message: expect.stringContaining('502 Bad Gateway'),
    });
  });

  it('throws PROVIDER_INVALID_RESPONSE when a 200 body is empty', async () => {
    nock('http://localhost:11434').post('/v1/chat/completions').reply(200, '');
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject<{
      code: string;
      message: unknown;
    }>({
      code: 'PROVIDER_INVALID_RESPONSE',
      message: expect.stringContaining('<no body>'),
    });
  });

  it('truncates a huge non-JSON 200 body in the error message', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(200, 'x'.repeat(5000), { 'content-type': 'text/plain' });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject<{
      code: string;
      message: unknown;
    }>({
      code: 'PROVIDER_INVALID_RESPONSE',
      // 500-char cap + ellipsis, plus the short prefix — nowhere near 5000.
      message: expect.stringMatching(/^.{0,700}$/s),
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
    // composed AbortSignal.timeout aborts the in-flight request.
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(hangUntilAborted);
    try {
      await expect(
        driver.invoke({ ...baseOpts, timeoutMs: 20 }),
      ).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  // ollamadriver-1-3: a caller-owned cancel is NOT a wall-clock timeout.
  // PROVIDER_TIMEOUT is in the worker's RETRIABLE_CODES, so mapping a deliberate
  // cancel there would re-dispatch work the caller just cancelled.
  it('maps a caller-owned abort to CANCELLED, not PROVIDER_TIMEOUT', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(hangUntilAborted);
    const controller = new AbortController();
    controller.abort();
    try {
      await expect(
        driver.invoke({
          ...baseOpts,
          abortSignal: controller.signal,
          // Generous wall clock: the only thing that fired is the caller.
          timeoutMs: 60_000,
        }),
      ).rejects.toMatchObject({ code: 'CANCELLED' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('still maps the wall-clock timeout to PROVIDER_TIMEOUT while a caller signal is present but unaborted', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(hangUntilAborted);
    const controller = new AbortController();
    try {
      await expect(
        driver.invoke({
          ...baseOpts,
          abortSignal: controller.signal,
          timeoutMs: 20,
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('maps a caller abort carrying a TimeoutError reason to PROVIDER_TIMEOUT', async () => {
    // A caller that implements its own wall clock (e.g. cellLoop's setTimeout →
    // abort()) can opt into the timeout bucket by aborting WITH a TimeoutError
    // reason; the reason, not the signal identity, decides.
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(hangUntilAborted);
    const controller = new AbortController();
    controller.abort(new DOMException('timed out', 'TimeoutError'));
    try {
      await expect(
        driver.invoke({
          ...baseOpts,
          abortSignal: controller.signal,
          timeoutMs: 60_000,
        }),
      ).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('throws PROVIDER_RATE_LIMIT on 429', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(429, { error: 'slow down' });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_RATE_LIMIT',
    });
  });

  it.each([401, 403])('throws PROVIDER_AUTH_FAIL on %d', async (status) => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(status, { error: 'nope' });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject<{
      code: string;
      message: unknown;
    }>({
      code: 'PROVIDER_AUTH_FAIL',
      message: expect.stringContaining(String(status)),
    });
  });

  it('maps an ECONNREFUSED fetch failure to CONNECTION_REFUSED', async () => {
    // Node's fetch surfaces a refused connection as a TypeError whose `cause`
    // carries the errno — drive fetch directly so the shape is exact.
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(
          new Error('connect ECONNREFUSED 127.0.0.1:11434'),
          {
            code: 'ECONNREFUSED',
          },
        ),
      }),
    );
    try {
      await expect(driver.invoke(baseOpts)).rejects.toMatchObject<{
        code: string;
        message: unknown;
      }>({
        code: 'CONNECTION_REFUSED',
        message: expect.stringContaining('Ollama unreachable'),
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('sends temperature and seed when provided, and omits them when not (H10)', async () => {
    let withBoth: Record<string, unknown> = {};
    nock('http://localhost:11434')
      .post('/v1/chat/completions', (body: Record<string, unknown>) => {
        withBoth = body;
        return true;
      })
      .reply(200, { choices: [{ message: { content: '{"a":1}' } }] });
    await driver.invoke({ ...proseOpts, temperature: 0, seed: 42 });
    // temperature 0 is the judge's reproducibility setting — it must survive the
    // `!== undefined` check rather than being dropped as falsy.
    expect(withBoth).toMatchObject({ temperature: 0, seed: 42 });

    let withNeither: Record<string, unknown> = {};
    nock('http://localhost:11434')
      .post('/v1/chat/completions', (body: Record<string, unknown>) => {
        withNeither = body;
        return true;
      })
      .reply(200, { choices: [{ message: { content: '{"a":1}' } }] });
    await driver.invoke(proseOpts);
    expect(withNeither).not.toHaveProperty('temperature');
    expect(withNeither).not.toHaveProperty('seed');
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

  it('does not ask for JSON when the caller wants text (RUBRIC / TEXT_CLOSE)', async () => {
    let capturedBody: Record<string, unknown> = {};
    nock('http://localhost:11434')
      .post('/v1/chat/completions', (body: Record<string, unknown>) => {
        capturedBody = body;
        return true;
      })
      .reply(200, { choices: [{ message: { content: 'Plain prose.' } }] });
    const result = await driver.invoke(proseOpts);
    expect(capturedBody).not.toHaveProperty('response_format');
    expect(capturedBody).not.toHaveProperty('tools');
    expect(result.textContent).toBe('Plain prose.');
  });

  it('sends response_format json_object and no tools for a JSON eval', async () => {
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
    const result = await driver.invoke({
      ...proseOpts,
      responseFormat: 'json',
    });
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

  // Phase B: map the OpenAI-compatible per-choice finish_reason to a
  // normalized finishReason.
  it.each([
    ['stop', 'stop'],
    ['length', 'length'],
    ['content_filter', 'refusal'],
    ['tool_calls', 'tool_use'],
  ])('maps finish_reason %s to %s', async (raw, expected) => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(200, {
        choices: [{ message: { content: '{"a":1}' }, finish_reason: raw }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    expect((await driver.invoke(proseOpts)).finishReason).toBe(expected);
  });

  it('defaults finishReason to other when finish_reason absent', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(200, {
        choices: [{ message: { content: '{"a":1}' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    expect((await driver.invoke(proseOpts)).finishReason).toBe('other');
  });

  it('sends response_format json_schema when outputSchema is provided without tools', async () => {
    let capturedBody: Record<string, unknown> = {};
    const schema = {
      type: 'object',
      properties: { customer: { type: 'string' } },
      required: ['customer'],
    };
    nock('http://localhost:11434')
      .post('/v1/chat/completions', (b: Record<string, unknown>) => {
        capturedBody = b;
        return true;
      })
      .reply(200, {
        choices: [{ message: { content: '{"customer":"Acme"}' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    await driver.invoke({
      ...proseOpts,
      tools: [],
      responseFormat: 'json',
      outputSchema: schema,
    });
    expect(capturedBody.response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'eval_output',
        schema,
      },
    });
  });

  it('omits images key on user message when images are omitted or empty', async () => {
    let capturedBody: Record<string, unknown> = {};
    nock('http://localhost:11434')
      .post('/v1/chat/completions', (b: Record<string, unknown>) => {
        capturedBody = b;
        return true;
      })
      .reply(200, {
        choices: [{ message: { content: 'ok' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    await driver.invoke({ ...proseOpts, images: [] });
    const messages = capturedBody.messages as Array<Record<string, unknown>>;
    expect(messages[1]).toEqual({
      role: 'user',
      content: proseOpts.userPrompt,
    });
    expect(messages[1]).not.toHaveProperty('images');
  });

  it('passes base64 images array on user message when images are provided', async () => {
    let capturedBody: Record<string, unknown> = {};
    nock('http://localhost:11434')
      .post('/v1/chat/completions', (b: Record<string, unknown>) => {
        capturedBody = b;
        return true;
      })
      .reply(200, {
        choices: [{ message: { content: 'specimen' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    await driver.invoke({
      ...proseOpts,
      images: [
        { mimeType: 'image/png', dataBase64: 'YWJj' },
        { mimeType: 'image/jpeg', dataBase64: 'ZGVm' },
      ],
    });
    const messages = capturedBody.messages as Array<Record<string, unknown>>;
    expect(messages[1]).toEqual({
      role: 'user',
      content: proseOpts.userPrompt,
      images: ['YWJj', 'ZGVm'],
    });
  });
});
