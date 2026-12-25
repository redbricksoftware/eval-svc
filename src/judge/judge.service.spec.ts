import { Test } from '@nestjs/testing';
import { AiModule, AiService } from '@nestjs/ai';
import { FakeModel, providerError } from '@nestjs/ai/testing';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { ProviderRateLimiter } from '../rateLimiter/provider-rate-limiter.js';
import { JudgeModelFactory } from './judge-model.factory.js';
import { JudgeService } from './judge.service.js';

describe('JudgeService (@nestjs/ai + @nestjs/resilience)', () => {
  const ORIGINAL_FALLBACK_PROVIDER = process.env.EVAL_JUDGE_FALLBACK_PROVIDER;
  const ORIGINAL_FALLBACK_MODEL = process.env.EVAL_JUDGE_FALLBACK_MODEL;

  afterEach(() => {
    if (ORIGINAL_FALLBACK_PROVIDER === undefined)
      delete process.env.EVAL_JUDGE_FALLBACK_PROVIDER;
    else process.env.EVAL_JUDGE_FALLBACK_PROVIDER = ORIGINAL_FALLBACK_PROVIDER;
    if (ORIGINAL_FALLBACK_MODEL === undefined)
      delete process.env.EVAL_JUDGE_FALLBACK_MODEL;
    else process.env.EVAL_JUDGE_FALLBACK_MODEL = ORIGINAL_FALLBACK_MODEL;
  });

  async function build(
    model: FakeModel,
    rateLimiter = new ProviderRateLimiter(),
    buildSpy?: (input: { provider: EvalProviderENUM; modelId: string }) => void,
  ) {
    const moduleRef = await Test.createTestingModule({
      imports: [AiModule.forRoot({ models: { default: model } })],
    }).compile();
    await moduleRef.init();
    const ai = moduleRef.get(AiService);
    const factory = {
      build: jest.fn(
        (input: { provider: EvalProviderENUM; modelId: string }) => {
          buildSpy?.({ provider: input.provider, modelId: input.modelId });
          return model;
        },
      ),
    } as unknown as JudgeModelFactory;
    const settings = {
      getResolved: () =>
        Promise.resolve({
          judgeModelProvider: EvalProviderENUM.ANTHROPIC,
          judgeModelId: 'claude-sonnet-5-6',
          ollamaBaseUrl: 'http://localhost:11434',
          anthropicApiKey: 'test-key',
          openaiApiKey: 'test-openai-key',
          geminiApiKey: null,
        }),
    };
    const judge = new JudgeService(ai, factory, settings as never, rateLimiter);
    return { judge, moduleRef, factory };
  }

  it('extracts structured equivalent + reasoning + token usage via generateObject', async () => {
    const model = new FakeModel([
      {
        object: { equivalent: true, reasoning: 'identical content' },
        usage: { inputTokens: 30, outputTokens: 10 },
      },
    ]);
    const { judge, moduleRef } = await build(model);
    const verdict = await judge.judge({
      expected: 'a',
      actual: 'a',
      capturedToolName: 'noop',
    });
    expect(verdict).toEqual({
      equivalent: true,
      reasoning: 'identical content',
      usage: {
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-sonnet-5-6',
        tokens: { in: 30, out: 10 },
      },
    });
    expect(model.calls[0]?.options.temperature).toBe(0);
    await moduleRef.close();
  });

  it('rejects stringy "false" equivalent as JUDGE_UNAVAILABLE (MALFORMED_VERDICT)', async () => {
    const model = new FakeModel([
      { object: { equivalent: 'false', reasoning: 'stringy' } },
    ]);
    const { judge, moduleRef } = await build(model);
    const verdict = await judge.judge({
      expected: 'a',
      actual: 'b',
      capturedToolName: 'noop',
    });
    expect(verdict.equivalent).toBe(false);
    expect(verdict.unavailable).toBe(true);
    expect(verdict.reasoning).toContain('MALFORMED_VERDICT');
    await moduleRef.close();
  });

  it('rejects missing reasoning field as unavailable without retrying', async () => {
    const model = new FakeModel([{ object: { equivalent: true } }]);
    const { judge, moduleRef } = await build(model);
    const verdict = await judge.judge({
      expected: 'a',
      actual: 'a',
      capturedToolName: 'noop',
    });
    expect(verdict.equivalent).toBe(false);
    expect(verdict.unavailable).toBe(true);
    expect(model.calls).toHaveLength(1);
    await moduleRef.close();
  });

  it('does not retry on 401 auth failure and returns JUDGE_UNAVAILABLE (PROVIDER_AUTH_FAIL)', async () => {
    const model = new FakeModel([
      providerError(401, { message: 'invalid api key' }),
    ]);
    const { judge, moduleRef } = await build(model);
    const verdict = await judge.judge({
      expected: 'a',
      actual: 'b',
      capturedToolName: 'noop',
    });
    expect(verdict.equivalent).toBe(false);
    expect(verdict.unavailable).toBe(true);
    expect(verdict.reasoning).toContain('PROVIDER_AUTH_FAIL');
    expect(model.calls).toHaveLength(1);
    await moduleRef.close();
  });

  it('retries transient 429/500 errors via @nestjs/resilience RetryPolicy and acquires rate limit per attempt', async () => {
    jest.useFakeTimers();
    try {
      const model = new FakeModel([
        providerError(429, { message: 'rate limited' }),
        providerError(500, { message: 'server error' }),
        {
          object: { equivalent: true, reasoning: 'ok after retry' },
          usage: { inputTokens: 12, outputTokens: 5 },
        },
      ]);
      const rateLimiter = new ProviderRateLimiter();
      const acquire = jest.spyOn(rateLimiter, 'acquire');
      const { judge, moduleRef } = await build(model, rateLimiter);

      const p = judge.judge({
        expected: 'a',
        actual: 'a',
        capturedToolName: 'noop',
      });
      await jest.advanceTimersByTimeAsync(10_000);
      const verdict = await p;

      expect(verdict).toMatchObject({
        equivalent: true,
        reasoning: 'ok after retry',
      });
      expect(model.calls).toHaveLength(3);
      expect(acquire).toHaveBeenCalledTimes(3);
      await moduleRef.close();
    } finally {
      jest.useRealTimers();
    }
  });

  it('falls back to configured EVAL_JUDGE_FALLBACK_* judge when primary fails', async () => {
    process.env.EVAL_JUDGE_FALLBACK_PROVIDER = EvalProviderENUM.OPENAI;
    process.env.EVAL_JUDGE_FALLBACK_MODEL = 'gpt-4o-mini';

    const model = new FakeModel([
      providerError(401, { message: 'anthropic key revoked' }),
      {
        object: { equivalent: true, reasoning: 'fallback verdict' },
        usage: { inputTokens: 20, outputTokens: 8 },
      },
    ]);
    const calls: Array<{ provider: EvalProviderENUM; modelId: string }> = [];
    const { judge, moduleRef } = await build(model, undefined, (c) =>
      calls.push(c),
    );

    const verdict = await judge.judge({
      expected: 'x',
      actual: 'x',
      capturedToolName: 'noop',
    });

    expect(verdict).toMatchObject({
      equivalent: true,
      reasoning: 'fallback verdict',
      usage: {
        provider: EvalProviderENUM.OPENAI,
        modelId: 'gpt-4o-mini',
        tokens: { in: 20, out: 8 },
      },
    });
    expect(calls).toEqual([
      {
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-sonnet-5-6',
      },
      { provider: EvalProviderENUM.OPENAI, modelId: 'gpt-4o-mini' },
    ]);
    await moduleRef.close();
  });

  it('falls back to DEFAULT_JUDGE_PROMPT when override is blank or whitespace', async () => {
    const model = new FakeModel([
      { object: { equivalent: true, reasoning: 'ok' } },
    ]);
    const { judge, moduleRef } = await build(model);
    await judge.judge({
      expected: 'a',
      actual: 'a',
      capturedToolName: 'noop',
      judgePromptOverride: '   \n ',
    });
    expect(model.calls[0]?.lastUserMessage).toContain(
      'exact-match judge for a tool-calling evaluation',
    );
    await moduleRef.close();
  });

  it('honors per-call judge model and prompt overrides', async () => {
    const model = new FakeModel([
      { object: { equivalent: true, reasoning: 'override' } },
    ]);
    const calls: Array<{ provider: EvalProviderENUM; modelId: string }> = [];
    const { judge, moduleRef } = await build(model, undefined, (c) =>
      calls.push(c),
    );
    await judge.judge({
      expected: 'x',
      actual: 'x',
      capturedToolName: 'noop',
      judgePromptOverride: 'CUSTOM_JUDGE_RULE',
      judge: {
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-opus-5-6',
      },
    });
    expect(calls[0]).toEqual({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
    });
    expect(model.calls[0]?.lastUserMessage).toContain('CUSTOM_JUDGE_RULE');
    await moduleRef.close();
  });
});
