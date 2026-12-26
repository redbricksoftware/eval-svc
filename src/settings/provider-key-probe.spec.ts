import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { probeProviderConnection } from './provider-key-probe.js';

describe('probeProviderConnection', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns ok:false without calling fetch when cloud API key is missing', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const result = await probeProviderConnection({
      provider: EvalProviderENUM.ANTHROPIC,
      apiKey: null,
      ollamaBaseUrl: null,
    });
    expect(result).toEqual({
      provider: EvalProviderENUM.ANTHROPIC,
      ok: false,
      latencyMs: 0,
      message: 'No API key configured.',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('validates Anthropic with x-api-key and anthropic-version headers', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ data: [] }), { status: 200 }),
      );
    const result = await probeProviderConnection({
      provider: EvalProviderENUM.ANTHROPIC,
      apiKey: 'sk-ant-test-secret',
      ollamaBaseUrl: null,
    });
    expect(result.ok).toBe(true);
    expect(result.provider).toBe(EvalProviderENUM.ANTHROPIC);
    expect(result.message).toBe('API key is valid');
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://api.anthropic.com/v1/models?limit=1',
      expect.objectContaining({
        method: 'GET',
        headers: {
          'x-api-key': 'sk-ant-test-secret',
          'anthropic-version': '2023-06-01',
        },
      }),
    );
  });

  it('redacts the API key when an error response echoes it back', async () => {
    const secret = 'sk-ant-super-secret-value';
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify({ error: { message: `Invalid key: ${secret}` } }),
          { status: 401 },
        ),
      );
    const result = await probeProviderConnection({
      provider: EvalProviderENUM.ANTHROPIC,
      apiKey: secret,
      ollamaBaseUrl: null,
    });
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain(secret);
    expect(result.message).toContain('[REDACTED]');
    expect(result.message).toContain('HTTP 401');
  });

  it('validates OpenAI with Authorization Bearer header', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ data: [] }), { status: 200 }),
      );
    const result = await probeProviderConnection({
      provider: EvalProviderENUM.OPENAI,
      apiKey: 'sk-openai-test',
      ollamaBaseUrl: null,
    });
    expect(result.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://api.openai.com/v1/models',
      expect.objectContaining({
        method: 'GET',
        headers: { Authorization: 'Bearer sk-openai-test' },
      }),
    );
  });

  it('returns friendly 401 message for OpenAI when error body is not JSON', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('unauthorized', { status: 401 }));
    const result = await probeProviderConnection({
      provider: EvalProviderENUM.OPENAI,
      apiKey: 'sk-bad',
      ollamaBaseUrl: null,
    });
    expect(result.ok).toBe(false);
    expect(result.message).toBe('Invalid API key (HTTP 401)');
  });

  it('validates Gemini with x-goog-api-key header and never puts key in URL', async () => {
    const key = 'AIza-test-gemini-key';
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ models: [] }), { status: 200 }),
      );
    const result = await probeProviderConnection({
      provider: EvalProviderENUM.GEMINI,
      apiKey: key,
      ollamaBaseUrl: null,
    });
    expect(result.ok).toBe(true);
    const [calledUrl, calledInit] = fetchSpy.mock.calls[0];
    const urlStr =
      typeof calledUrl === 'string'
        ? calledUrl
        : calledUrl instanceof URL
          ? calledUrl.toString()
          : calledUrl.url;
    expect(urlStr).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
    );
    expect(urlStr).not.toContain(key);
    expect(calledInit?.headers).toEqual({ 'x-goog-api-key': key });
  });

  it('returns friendly 402/403 status messages for Gemini', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('no body', { status: 402 }))
      .mockResolvedValueOnce(new Response('no body', { status: 403 }));
    const r402 = await probeProviderConnection({
      provider: EvalProviderENUM.GEMINI,
      apiKey: 'AIza-bad',
      ollamaBaseUrl: null,
    });
    expect(r402.ok).toBe(false);
    expect(r402.message).toBe(
      'Insufficient credits or billing required (HTTP 402)',
    );
    const r403 = await probeProviderConnection({
      provider: EvalProviderENUM.GEMINI,
      apiKey: 'AIza-bad',
      ollamaBaseUrl: null,
    });
    expect(r403.ok).toBe(false);
    expect(r403.message).toBe('Access denied (HTTP 403)');
  });

  it('returns ok:false for Ollama when baseUrl is missing', async () => {
    const result = await probeProviderConnection({
      provider: EvalProviderENUM.OLLAMA,
      apiKey: null,
      ollamaBaseUrl: null,
    });
    expect(result).toEqual({
      provider: EvalProviderENUM.OLLAMA,
      ok: false,
      latencyMs: 0,
      message: 'No Ollama base URL configured.',
    });
  });

  it('connects to Ollama and reports available model count', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          models: [{ name: 'llama3.1:8b' }, { name: 'qwen3:latest' }],
        }),
        { status: 200 },
      ),
    );
    const result = await probeProviderConnection({
      provider: EvalProviderENUM.OLLAMA,
      apiKey: null,
      ollamaBaseUrl: 'http://8.8.8.8:11434',
    });
    expect(result.ok).toBe(true);
    expect(result.message).toBe('Connected (2 models available)');
  });

  it('blocks SSRF metadata hosts for Ollama', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const result = await probeProviderConnection({
      provider: EvalProviderENUM.OLLAMA,
      apiKey: null,
      ollamaBaseUrl: 'http://169.254.169.254',
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain('host not allowed');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('handles Ollama singular model count, HTTP error, timeout, and network errors', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ models: [{ name: 'only-one' }] }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response('err', { status: 502 }))
      .mockRejectedValueOnce(
        Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
      )
      .mockRejectedValueOnce(new Error('ECONNRESET'));

    const one = await probeProviderConnection({
      provider: EvalProviderENUM.OLLAMA,
      apiKey: null,
      ollamaBaseUrl: 'http://8.8.8.8:11434',
    });
    expect(one.ok).toBe(true);
    expect(one.message).toBe('Connected (1 model available)');

    const badStatus = await probeProviderConnection({
      provider: EvalProviderENUM.OLLAMA,
      apiKey: null,
      ollamaBaseUrl: 'http://8.8.8.8:11434',
    });
    expect(badStatus.ok).toBe(false);
    expect(badStatus.message).toBe('Ollama returned HTTP 502');

    const timedOut = await probeProviderConnection({
      provider: EvalProviderENUM.OLLAMA,
      apiKey: null,
      ollamaBaseUrl: 'http://8.8.8.8:11434',
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.message).toBe('Connection timed out');

    const netErr = await probeProviderConnection({
      provider: EvalProviderENUM.OLLAMA,
      apiKey: null,
      ollamaBaseUrl: 'http://8.8.8.8:11434',
    });
    expect(netErr.ok).toBe(false);
    expect(netErr.message).toBe('ECONNRESET');
  });

  it('handles cloud 429/500, long error truncation, timeout, and redacted network errors', async () => {
    const secret = 'sk-cloud-secret';
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('limit', { status: 429 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'x'.repeat(220) }), {
          status: 500,
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('aborted'), { name: 'AbortError' }),
      )
      .mockRejectedValueOnce(new Error(`leak ${secret}`));

    const r429 = await probeProviderConnection({
      provider: EvalProviderENUM.OPENAI,
      apiKey: secret,
      ollamaBaseUrl: null,
    });
    expect(r429.message).toBe('Rate limited (HTTP 429)');

    const r500 = await probeProviderConnection({
      provider: EvalProviderENUM.OPENAI,
      apiKey: secret,
      ollamaBaseUrl: null,
    });
    expect(r500.message).toContain('… (HTTP 500)');

    const rTimeout = await probeProviderConnection({
      provider: EvalProviderENUM.OPENAI,
      apiKey: secret,
      ollamaBaseUrl: null,
    });
    expect(rTimeout.message).toBe('Connection timed out');

    const rNet = await probeProviderConnection({
      provider: EvalProviderENUM.OPENAI,
      apiKey: secret,
      ollamaBaseUrl: null,
    });
    expect(rNet.message).not.toContain(secret);
    expect(rNet.message).toContain('[REDACTED]');
  });

  it('throws on unsupported cloud provider enum values', async () => {
    await expect(
      probeProviderConnection({
        provider: 'BOGUS' as EvalProviderENUM,
        apiKey: 'k',
        ollamaBaseUrl: null,
      }),
    ).rejects.toThrow(/Unsupported cloud provider/);
  });
});
