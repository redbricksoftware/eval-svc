import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { MockLLMDriver } from './mock.driver.js';
import { DriverError } from '../errors.js';

describe('MockLLMDriver', () => {
  it('returns the queued tool call response', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({
      toolCalls: [{ name: 'create_invoice', args: { customer_name: 'Acme' } }],
      tokens: { in: 100, out: 50 },
      latencyMs: 12,
    });
    const result = await driver.invoke({
      systemPrompt: 'sys',
      userPrompt: 'user',
      tools: [],
      modelId: 'mock-1',
      timeoutMs: 1000,
      forceToolUse: 'ANY',
      abortSignal: new AbortController().signal,
    });
    expect(result.toolCalls).toEqual([
      { name: 'create_invoice', args: { customer_name: 'Acme' } },
    ]);
    expect(result.tokens).toEqual({ in: 100, out: 50 });
    expect(result.latencyMs).toBe(12);
  });

  it('throws queued DriverError to simulate provider failures', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.OPENAI);
    driver.queueError(new DriverError('PROVIDER_RATE_LIMIT', 'simulated 429'));
    await expect(
      driver.invoke({
        systemPrompt: '',
        userPrompt: '',
        tools: [],
        modelId: 'm',
        timeoutMs: 1000,
        forceToolUse: 'ANY',
        abortSignal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMIT' });
  });

  it('throws when no response queued', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.GEMINI);
    await expect(
      driver.invoke({
        systemPrompt: '',
        userPrompt: '',
        tools: [],
        modelId: 'm',
        timeoutMs: 1000,
        forceToolUse: 'ANY',
        abortSignal: new AbortController().signal,
      }),
    ).rejects.toThrow(/no response queued/i);
  });

  it('records invocations for assertion', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({ toolCalls: [{ name: 't', args: {} }] });
    await driver.invoke({
      systemPrompt: 'sys',
      userPrompt: 'user',
      tools: [{ name: 't', description: 'd', inputSchema: {} }],
      modelId: 'm',
      timeoutMs: 1000,
      forceToolUse: 'ANY',
      abortSignal: new AbortController().signal,
    });
    expect(driver.invocations).toHaveLength(1);
    expect(driver.invocations[0].userPrompt).toBe('user');
  });

  // Phase B: the mock reports a normalized finishReason like a real driver.
  it('defaults finishReason to stop when unset', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({ toolCalls: [], textContent: '{"a":1}' });
    const result = await driver.invoke({
      systemPrompt: 'sys',
      userPrompt: 'user',
      tools: [],
      modelId: 'm',
      timeoutMs: 1000,
      forceToolUse: 'ANY',
      abortSignal: new AbortController().signal,
    });
    expect(result.finishReason).toBe('stop');
  });

  it('returns the queued finishReason override', async () => {
    const driver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driver.queueResponse({ toolCalls: [], finishReason: 'length' });
    const result = await driver.invoke({
      systemPrompt: 'sys',
      userPrompt: 'user',
      tools: [],
      modelId: 'm',
      timeoutMs: 1000,
      forceToolUse: 'ANY',
      abortSignal: new AbortController().signal,
    });
    expect(result.finishReason).toBe('length');
  });
});
