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
    expect(model.calls[0]?.options.temperature).toBeUndefined();
    expect(model.calls[0]?.options.seed).toBeUndefined();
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

  describe('sampling parameter and seed gating', () => {
    it.each([
      {
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-sonnet-5-6',
        expectTemp: undefined,
        expectSeed: undefined,
      },
      {
        provider: EvalProviderENUM.GEMINI,
        modelId: 'gemini-3.8-flash',
        expectTemp: undefined,
        expectSeed: 1,
      },
      {
        provider: EvalProviderENUM.GEMINI,
        modelId: 'gemini-4-hydrogen',
        expectTemp: undefined,
        expectSeed: 1,
      },
      {
        provider: EvalProviderENUM.GEMINI,
        modelId: 'gemini-helium',
        expectTemp: undefined,
        expectSeed: 1,
      },
      {
        provider: EvalProviderENUM.GEMINI,
        modelId: 'gemini-2.0-flash',
        expectTemp: 0,
        expectSeed: 1,
      },
      {
        provider: EvalProviderENUM.OPENAI,
        modelId: 'gpt-4o-mini',
        expectTemp: 0,
        expectSeed: undefined,
      },
      {
        provider: EvalProviderENUM.OPENAI,
        modelId: 'gpt-5',
        expectTemp: undefined,
        expectSeed: undefined,
      },
      {
        provider: EvalProviderENUM.OPENAI,
        modelId: 'o3-mini',
        expectTemp: undefined,
        expectSeed: undefined,
      },
      {
        provider: EvalProviderENUM.OLLAMA,
        modelId: 'llama3.1:8b',
        expectTemp: 0,
        expectSeed: 1,
      },
    ])(
      'gates temperature and seed for $provider / $modelId',
      async ({ provider, modelId, expectTemp, expectSeed }) => {
        const model = new FakeModel([
          { object: { equivalent: true, reasoning: 'ok' } },
        ]);
        const { judge, moduleRef } = await build(model);
        await judge.judge({
          expected: 'a',
          actual: 'a',
          capturedToolName: 'noop',
          judge: { provider, modelId },
        });
        expect(model.calls[0]?.options.temperature).toBe(expectTemp);
        expect(model.calls[0]?.options.seed).toBe(expectSeed);
        await moduleRef.close();
      },
    );

    it('does not fall back on AiOutputError (MALFORMED_VERDICT) even when fallback is configured', async () => {
      process.env.EVAL_JUDGE_FALLBACK_PROVIDER = EvalProviderENUM.OPENAI;
      process.env.EVAL_JUDGE_FALLBACK_MODEL = 'gpt-4o-mini';

      const model = new FakeModel([
        { object: { equivalent: 'false', reasoning: 'malformed' } },
        { object: { equivalent: true, reasoning: 'should not be called' } },
      ]);
      const calls: Array<{ provider: EvalProviderENUM; modelId: string }> = [];
      const { judge, moduleRef } = await build(model, undefined, (c) =>
        calls.push(c),
      );

      const verdict = await judge.judge({
        expected: 'a',
        actual: 'b',
        capturedToolName: 'noop',
      });

      expect(verdict.unavailable).toBe(true);
      expect(verdict.reasoning).toContain('MALFORMED_VERDICT');
      expect(calls).toHaveLength(1);
      expect(model.calls).toHaveLength(1);
      await moduleRef.close();
    });

    it('applies sampling-param and seed gating to the fallback judge call', async () => {
      process.env.EVAL_JUDGE_FALLBACK_PROVIDER = EvalProviderENUM.GEMINI;
      process.env.EVAL_JUDGE_FALLBACK_MODEL = 'gemini-2.0-flash';

      const model = new FakeModel([
        providerError(401, { message: 'primary auth failed' }),
        {
          object: { equivalent: true, reasoning: 'gemini fallback' },
          usage: { inputTokens: 15, outputTokens: 6 },
        },
      ]);
      const { judge, moduleRef } = await build(model);

      const verdict = await judge.judge({
        expected: 'a',
        actual: 'a',
        capturedToolName: 'noop',
      });

      expect(verdict.equivalent).toBe(true);
      expect(model.calls[0]?.options.temperature).toBeUndefined();
      expect(model.calls[0]?.options.seed).toBeUndefined();
      expect(model.calls[1]?.options.temperature).toBe(0);
      expect(model.calls[1]?.options.seed).toBe(1);
      await moduleRef.close();
    });

    it('maps 429, 5xx, other HTTP, TimeoutError, and generic errors to structured error codes', async () => {
      jest.useFakeTimers();
      try {
        // 429 exhausting retries
        const m429 = new FakeModel([
          providerError(429, { message: 'too many' }),
          providerError(429, { message: 'too many' }),
          providerError(429, { message: 'too many' }),
        ]);
        const b429 = await build(m429);
        const p429 = b429.judge.judge({
          expected: 'a',
          actual: 'b',
          capturedToolName: 'noop',
        });
        await jest.advanceTimersByTimeAsync(10_000);
        expect((await p429).reasoning).toContain('PROVIDER_RATE_LIMIT');
        await b429.moduleRef.close();

        // 503 exhausting retries
        const m503 = new FakeModel([
          providerError(503, { message: 'down' }),
          providerError(503, { message: 'down' }),
          providerError(503, { message: 'down' }),
        ]);
        const b503 = await build(m503);
        const p503 = b503.judge.judge({
          expected: 'a',
          actual: 'b',
          capturedToolName: 'noop',
        });
        await jest.advanceTimersByTimeAsync(10_000);
        expect((await p503).reasoning).toContain('PROVIDER_5XX');
        await b503.moduleRef.close();

        // 400 non-retryable client HTTP error
        const m400 = new FakeModel([
          providerError(400, { message: 'bad req' }),
        ]);
        const b400 = await build(m400);
        const v400 = await b400.judge.judge({
          expected: 'a',
          actual: 'b',
          capturedToolName: 'noop',
        });
        expect(v400.reasoning).toContain('PROVIDER_HTTP_400');
        expect(m400.calls).toHaveLength(1);
        await b400.moduleRef.close();

        // TimeoutError retries then surfaces PROVIDER_TIMEOUT
        const timeoutErr = Object.assign(new Error('timed out'), {
          name: 'TimeoutError',
        });
        const mTimeout = new FakeModel([timeoutErr, timeoutErr, timeoutErr]);
        const bTimeout = await build(mTimeout);
        const pTimeout = bTimeout.judge.judge({
          expected: 'a',
          actual: 'b',
          capturedToolName: 'noop',
        });
        await jest.advanceTimersByTimeAsync(10_000);
        expect((await pTimeout).reasoning).toContain('PROVIDER_TIMEOUT');
        await bTimeout.moduleRef.close();

        // Unknown non-APICallError error
        const mUnknown = new FakeModel([
          new Error('weird boom'),
          new Error('weird boom'),
          new Error('weird boom'),
        ]);
        const bUnknown = await build(mUnknown);
        const pUnknown = bUnknown.judge.judge({
          expected: 'a',
          actual: 'b',
          capturedToolName: 'noop',
        });
        await jest.advanceTimersByTimeAsync(10_000);
        expect((await pUnknown).reasoning).toContain('UNKNOWN');
        await bUnknown.moduleRef.close();
      } finally {
        jest.useRealTimers();
      }
    });

    it('returns unavailable when both primary and fallback judges fail', async () => {
      process.env.EVAL_JUDGE_FALLBACK_PROVIDER = EvalProviderENUM.OLLAMA;
      process.env.EVAL_JUDGE_FALLBACK_MODEL = 'llama3.1:8b';

      const model = new FakeModel([
        providerError(401, { message: 'primary fail' }),
        providerError(403, { message: 'fallback fail' }),
      ]);
      const { judge, moduleRef } = await build(model);
      const verdict = await judge.judge({
        expected: 'a',
        actual: 'b',
        capturedToolName: 'noop',
      });
      expect(verdict.unavailable).toBe(true);
      expect(verdict.reasoning).toContain('PROVIDER_AUTH_FAIL');
      expect(model.calls).toHaveLength(2);
      await moduleRef.close();
    });

    it('ignores invalid EVAL_JUDGE_FALLBACK_PROVIDER env values', async () => {
      process.env.EVAL_JUDGE_FALLBACK_PROVIDER = 'INVALID_PROVIDER';
      process.env.EVAL_JUDGE_FALLBACK_MODEL = 'some-model';

      const model = new FakeModel([
        providerError(401, { message: 'primary fail' }),
      ]);
      const { judge, moduleRef } = await build(model);
      const verdict = await judge.judge({
        expected: 'a',
        actual: 'b',
        capturedToolName: 'noop',
      });
      expect(verdict.unavailable).toBe(true);
      expect(model.calls).toHaveLength(1);
      await moduleRef.close();
    });
  });
});
