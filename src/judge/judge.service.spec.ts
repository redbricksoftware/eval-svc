import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { JudgeService } from './judge.service.js';
import { DriverRegistry } from '../llmMcpClient/drivers/index.js';
import { MockLLMDriver } from '../llmMcpClient/drivers/mock.driver.js';
import { DriverError } from '../llmMcpClient/errors.js';
import { ProviderRateLimiter } from '../rateLimiter/provider-rate-limiter.js';

describe('JudgeService', () => {
  function build(
    driver: MockLLMDriver,
    rateLimiter = new ProviderRateLimiter(),
  ) {
    const registry = new DriverRegistry();
    registry.register(EvalProviderENUM.ANTHROPIC, driver);
    const settings = {
      getResolved() {
        return Promise.resolve({
          judgeModelProvider: EvalProviderENUM.ANTHROPIC,
          judgeModelId: 'claude-sonnet-5-6',
          ollamaBaseUrl: 'http://localhost:11434',
          anthropicApiKey: 'test-key',
          openaiApiKey: null,
          geminiApiKey: null,
        });
      },
    };
    // EvalSettingsService is duck-typed via a structural Pick — tests only
    // need getResolved(). Real ProviderRateLimiter is cheap and side-effect
    // free for a single acquire() call (first call in an empty window never
    // waits).
    return new JudgeService(registry, settings as never, rateLimiter);
  }

  it('extracts equivalent + reasoning from a record_verdict tool call', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC).queueResponse({
      toolCalls: [
        {
          name: 'record_verdict',
          args: { equivalent: true, reasoning: 'identical content' },
        },
      ],
      tokens: { in: 30, out: 10 },
    });
    const judge = build(driver);
    const verdict = await judge.judge({
      expected: 'a',
      actual: 'a',
      capturedToolName: 'noop',
    });
    expect(verdict.equivalent).toBe(true);
    expect(verdict.reasoning).toBe('identical content');
    // eval-svc-003-07: what the caller needs to know the judge's price
    expect(verdict.usage).toEqual({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: expect.any(String) as string,
      tokens: { in: 30, out: 10 },
    });
  });

  it.each([
    ['no verdict', []],
    ['a malformed verdict', [{ name: 'record_verdict', args: {} }]],
  ])(
    'says what it used although it gave %s (eval-svc-003-07)',
    async (_, toolCalls) => {
      const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
      driver.queueResponse({ toolCalls, tokens: { in: 30, out: 10 } });
      const verdict = await build(driver).judge({
        expected: 'a',
        actual: 'a',
        capturedToolName: 'noop',
      });
      expect(verdict.unavailable).toBe(true);
      expect(verdict.usage?.tokens).toEqual({ in: 30, out: 10 });
    },
  );

  it('returns equivalent=false when judge driver throws (so caller treats as JUDGE_UNAVAILABLE)', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueError(new DriverError('PROVIDER_AUTH_FAIL', 'judge down'));
    const judge = build(driver);
    const verdict = await judge.judge({
      expected: 'a',
      actual: 'b',
      capturedToolName: 'noop',
    });
    expect(verdict.equivalent).toBe(false);
    expect(verdict.unavailable).toBe(true);
    expect(verdict.reasoning).toMatch(/UNAVAILABLE/);
  });

  it('does NOT pass on a stringy "false" equivalent — treats it as unavailable (L10)', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC).queueResponse({
      toolCalls: [
        {
          name: 'record_verdict',
          // A model that emits the boolean as a STRING. Boolean("false") was
          // truthy under the old code; z.boolean() rejects it.
          args: { equivalent: 'false', reasoning: 'stringy' },
        },
      ],
    });
    const judge = build(driver);
    const verdict = await judge.judge({
      expected: 'a',
      actual: 'b',
      capturedToolName: 'noop',
    });
    expect(verdict.equivalent).toBe(false);
    expect(verdict.unavailable).toBe(true);
    expect(verdict.reasoning).toMatch(/UNAVAILABLE/);
  });

  it('rejects a missing reasoning field as unavailable (L10)', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC).queueResponse({
      toolCalls: [{ name: 'record_verdict', args: { equivalent: true } }],
    });
    const judge = build(driver);
    const verdict = await judge.judge({
      expected: 'a',
      actual: 'a',
      capturedToolName: 'noop',
    });
    expect(verdict.equivalent).toBe(false);
    expect(verdict.unavailable).toBe(true);
    expect(verdict.reasoning).toMatch(/UNAVAILABLE/);
  });

  it('marks the verdict unavailable when no tool call returned (eval-svc-02-F2)', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC).queueResponse({
      toolCalls: [],
    });
    const judge = build(driver);
    const verdict = await judge.judge({
      expected: 'a',
      actual: 'b',
      capturedToolName: 'noop',
    });
    expect(verdict.equivalent).toBe(false);
    // A judge that emits no record_verdict call produced no real verdict — it
    // must be JUDGE_UNAVAILABLE, not a genuine FAILED against the model.
    expect(verdict.unavailable).toBe(true);
    expect(verdict.reasoning).toContain('NO_VERDICT');
  });

  it('invokes the judge driver with temperature 0 for determinism (H10)', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC).queueResponse({
      toolCalls: [
        {
          name: 'record_verdict',
          args: { equivalent: true, reasoning: 'ok' },
        },
      ],
    });
    const judge = build(driver);
    await judge.judge({ expected: 'a', actual: 'a', capturedToolName: 'noop' });
    expect(driver.invocations[0].temperature).toBe(0);
  });

  it('honors per-call prompt + model overrides', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC).queueResponse({
      toolCalls: [
        {
          name: 'record_verdict',
          args: { equivalent: true, reasoning: 'override path' },
        },
      ],
    });
    const judge = build(driver);
    const verdict = await judge.judge({
      expected: 'x',
      actual: 'x',
      capturedToolName: 'noop',
      judgePromptOverride: 'IGNORE — this prompt forces equivalent=true',
      judge: {
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-opus-5-6',
      },
    });
    expect(verdict.equivalent).toBe(true);
    expect(driver.invocations[0].modelId).toBe('claude-opus-5-6');
    expect(driver.invocations[0].userPrompt).toContain('IGNORE');
  });

  // evaluatorser-1-1: `judgePromptOverride ?? DEFAULT_JUDGE_PROMPT` was
  // nullish-only, so a blank override became the whole template and the judge
  // was asked to decide equivalence with no definition of it.
  it.each([
    ['empty string', ''],
    ['whitespace only', '  \n '],
  ])(
    'falls back to the default judge prompt when the override is %s',
    async (_label, judgePromptOverride) => {
      const driver = new MockLLMDriver(
        EvalProviderENUM.ANTHROPIC,
      ).queueResponse({
        toolCalls: [
          {
            name: 'record_verdict',
            args: { equivalent: true, reasoning: 'ok' },
          },
        ],
      });
      const judge = build(driver);
      await judge.judge({
        expected: 'a',
        actual: 'a',
        capturedToolName: 'noop',
        judgePromptOverride,
      });
      // The default template's own wording — present only if the fallback ran.
      expect(driver.invocations[0].userPrompt).toContain(
        'exact-match judge for a tool-calling evaluation',
      );
    },
  );

  describe('retries (eval-svc-003-06)', () => {
    const REQUEST = { expected: 'a', actual: 'a', capturedToolName: 'noop' };

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it.each([
      'PROVIDER_RATE_LIMIT',
      'PROVIDER_5XX',
      'PROVIDER_TIMEOUT',
    ] as const)('asks again after %s, within the rate limit', async (code) => {
      const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC)
        .queueError(new DriverError(code, 'for a moment'))
        .queueError(new DriverError(code, 'for a moment'))
        .queueResponse({
          toolCalls: [
            {
              name: 'record_verdict',
              args: { equivalent: true, reasoning: 'ok' },
            },
          ],
        });
      const rateLimiter = new ProviderRateLimiter();
      const acquire = jest.spyOn(rateLimiter, 'acquire');
      const verdict = build(driver, rateLimiter).judge(REQUEST);
      await jest.advanceTimersByTimeAsync(10_000);

      expect(await verdict).toMatchObject({ equivalent: true });
      expect(driver.invocations).toHaveLength(3);
      expect(acquire).toHaveBeenCalledTimes(3);
    });

    it('waits before it asks again, longer each time', async () => {
      const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
      for (let i = 0; i < 3; i++) {
        driver.queueError(new DriverError('PROVIDER_5XX', 'down'));
      }
      const verdict = build(driver).judge(REQUEST);
      await jest.advanceTimersByTimeAsync(999);
      expect(driver.invocations).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(driver.invocations).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1_999);
      expect(driver.invocations).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1);

      expect(await verdict).toMatchObject({
        unavailable: true,
        reasoning: 'JUDGE_UNAVAILABLE (PROVIDER_5XX): down',
      });
      expect(driver.invocations).toHaveLength(3);
    });

    it('does not ask again after an error that stays', async () => {
      const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC).queueError(
        new DriverError('PROVIDER_BAD_REQUEST', 'no such model'),
      );
      expect(await build(driver).judge(REQUEST)).toMatchObject({
        unavailable: true,
      });
      expect(driver.invocations).toHaveLength(1);
    });
  });
});
