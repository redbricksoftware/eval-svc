import { jest } from '@jest/globals';
import { ServiceUnavailableException } from '@nestjs/common';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import type { ConcreteLanguageModel } from './judge-model.factory.js';

const fetchOllamaPinnedMock =
  jest.fn<
    (origin: string, path: string, init?: RequestInit) => Promise<Response>
  >();

jest.unstable_mockModule('../llmMcpClient/ollama-ssrf.guard.js', () => ({
  fetchOllamaPinned: fetchOllamaPinnedMock,
}));

const { JudgeModelFactory } = await import('./judge-model.factory.js');

describe('JudgeModelFactory', () => {
  afterEach(() => {
    fetchOllamaPinnedMock.mockReset();
  });

  it('returns testModelOverride when injected', () => {
    const override = {
      provider: 'fake',
      modelId: 'fake-model',
    } as unknown as ConcreteLanguageModel;
    const factory = new JudgeModelFactory(override);
    expect(
      factory.build({
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-sonnet-4',
      }),
    ).toBe(override);
  });

  it.each([
    [EvalProviderENUM.ANTHROPIC, 'claude-sonnet-4', /Anthropic API key/],
    [EvalProviderENUM.OPENAI, 'gpt-4o-mini', /OpenAI API key/],
    [EvalProviderENUM.GEMINI, 'gemini-2.0-flash', /Gemini API key/],
  ])(
    'throws ServiceUnavailableException when %s apiKey is missing',
    (provider, modelId, pattern) => {
      const factory = new JudgeModelFactory();
      expect(() => factory.build({ provider, modelId })).toThrow(
        ServiceUnavailableException,
      );
      expect(() => factory.build({ provider, modelId })).toThrow(pattern);
    },
  );

  it('builds concrete models for Anthropic, OpenAI, and Gemini when apiKey is present', () => {
    const factory = new JudgeModelFactory();
    const anth = factory.build({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-sonnet-4',
      apiKey: 'sk-ant-test',
    });
    expect(anth.modelId).toBe('claude-sonnet-4');

    const oai = factory.build({
      provider: EvalProviderENUM.OPENAI,
      modelId: 'gpt-4o-mini',
      apiKey: 'sk-oai-test',
    });
    expect(oai.modelId).toBe('gpt-4o-mini');

    const gem = factory.build({
      provider: EvalProviderENUM.GEMINI,
      modelId: 'gemini-2.0-flash',
      apiKey: 'AIza-test',
    });
    expect(gem.modelId).toBe('gemini-2.0-flash');
  });

  it('builds an Ollama model wired to fetchOllamaPinned and strips trailing slashes', async () => {
    fetchOllamaPinnedMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 1,
          model: 'llama3.1:8b',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const factory = new JudgeModelFactory();
    const model = factory.build({
      provider: EvalProviderENUM.OLLAMA,
      modelId: 'llama3.1:8b',
      ollamaBaseUrl: 'http://ollama.example.com:11434///',
    });
    expect(model.modelId).toBe('llama3.1:8b');

    await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    });
    expect(fetchOllamaPinnedMock).toHaveBeenCalledWith(
      'http://ollama.example.com:11434',
      '/v1/chat/completions',
      expect.anything(),
    );
  });

  it('uses default localhost Ollama URL when ollamaBaseUrl is omitted', () => {
    const factory = new JudgeModelFactory();
    const model = factory.build({
      provider: EvalProviderENUM.OLLAMA,
      modelId: 'qwen3:latest',
    });
    expect(model.modelId).toBe('qwen3:latest');
  });

  it('throws ServiceUnavailableException for unsupported provider', () => {
    const factory = new JudgeModelFactory();
    expect(() =>
      factory.build({
        provider: 'BOGUS' as EvalProviderENUM,
        modelId: 'x',
      }),
    ).toThrow(/Unsupported judge provider/);
  });
});
