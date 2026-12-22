import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { JudgeService } from './judge.service.js';
import { DriverRegistry } from '../llmMcpClient/drivers/index.js';
import { MockLLMDriver } from '../llmMcpClient/drivers/mock.driver.js';
import { DriverError } from '../llmMcpClient/errors.js';
import { ProviderRateLimiter } from '../rateLimiter/provider-rate-limiter.js';

describe('JudgeService', () => {
  function build(driver: MockLLMDriver) {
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
    return new JudgeService(
      registry,
      settings as never,
      new ProviderRateLimiter(),
    );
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
  });

  it('returns equivalent=false when judge driver throws (so caller treats as JUDGE_UNAVAILABLE)', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueError(new DriverError('PROVIDER_5XX', 'judge down'));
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
      judgeModelOverride: 'claude-opus-5-6',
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
});
