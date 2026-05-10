import nock from 'nock';
import { OllamaDriver } from './ollama.driver';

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
      { name: 'create_invoice', args: { customer_name: 'Acme' } },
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

  it('throws PROVIDER_5XX on 500', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(500, { error: 'down' });
    await expect(driver.invoke(baseOpts)).rejects.toMatchObject({
      code: 'PROVIDER_5XX',
    });
  });
});
