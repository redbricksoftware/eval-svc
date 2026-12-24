import nock from 'nock';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import type { DriverInvokeOpts } from '../types.js';

const ORIGINAL = process.env.EVAL_MAX_OUTPUT_TOKENS;

/** The value is read when the module loads. */
async function load(value?: string) {
  if (value === undefined) delete process.env.EVAL_MAX_OUTPUT_TOKENS;
  else process.env.EVAL_MAX_OUTPUT_TOKENS = value;
  jest.resetModules();
  return {
    ...(await import('./output-budget.js')),
    ...(await import('./index.js')),
    ...(await import('../../costCalculator/local-cost-calculator.js')),
  };
}

describe('the cap on output tokens (eval-svc-004-02)', () => {
  afterAll(() => {
    if (ORIGINAL === undefined) delete process.env.EVAL_MAX_OUTPUT_TOKENS;
    else process.env.EVAL_MAX_OUTPUT_TOKENS = ORIGINAL;
  });
  afterEach(() => nock.cleanAll());

  it.each([undefined, '', 'many', '0', '-5', '15', 'Infinity'])(
    'is 16,000 when the variable is %p',
    async (value) => {
      expect((await load(value)).MAX_OUTPUT_TOKENS).toBe(16_000);
    },
  );

  it.each([
    [EvalProviderENUM.ANTHROPIC, 'https://api.anthropic.com', 'max_tokens'],
    [EvalProviderENUM.OPENAI, 'https://api.openai.com', 'max_output_tokens'],
    [
      EvalProviderENUM.GEMINI,
      'https://generativelanguage.googleapis.com',
      'maxOutputTokens',
    ],
    [EvalProviderENUM.OLLAMA, 'http://localhost:11434', 'max_tokens'],
  ])(
    'goes to %s with the value of the environment',
    async (provider, host, field) => {
      const { defaultDriverRegistry } = await load('32000');
      let sent = '';
      nock(host)
        .post(/.*/, (body: unknown) => {
          sent = JSON.stringify(body);
          return true;
        })
        .reply(200, {});
      const opts: DriverInvokeOpts = {
        systemPrompt: 's',
        userPrompt: 'u',
        tools: [],
        modelId: 'some-model',
        timeoutMs: 5_000,
        forceToolUse: 'AUTO',
        apiKey: 'test-key',
      };
      await defaultDriverRegistry().get(provider).invoke(opts);
      expect(sent).toContain(`"${field}":32000`);
    },
  );

  it('is what an estimate counts with', async () => {
    const { LocalCostCalculator } = await load('32000');
    const input = {
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      promptChars: 0,
    };
    const cost = await new LocalCostCalculator().estimateCost(input);
    expect(cost).toBeCloseTo((32_000 / 1_000_000) * 20, 8);
  });
});
