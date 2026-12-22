import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import {
  omitsSamplingParams,
  rejectsForcedToolChoice,
} from './sampling-params-policy.js';

describe('omitsSamplingParams', () => {
  it.each([
    [EvalProviderENUM.ANTHROPIC, 'claude-fable-5-2', true],
    [EvalProviderENUM.ANTHROPIC, 'claude-opus-5-6', true],
    [EvalProviderENUM.ANTHROPIC, 'claude-sonnet-5-6', true],
    [EvalProviderENUM.ANTHROPIC, 'claude-haiku-5-5', true],
    [EvalProviderENUM.ANTHROPIC, 'claude-opus-4-7', true],
    [EvalProviderENUM.ANTHROPIC, 'claude-sonnet-4-6', false],
    [EvalProviderENUM.ANTHROPIC, 'claude-haiku-4-5-20251001', false],
    [EvalProviderENUM.ANTHROPIC, 'claude-3-5-sonnet-20241022', false],
    [EvalProviderENUM.OPENAI, 'gpt-6.3-astra', true],
    [EvalProviderENUM.OPENAI, 'gpt-6-luna', true],
    [EvalProviderENUM.OPENAI, 'o3-mini', true],
    [EvalProviderENUM.OPENAI, 'gpt-4.1', false],
    [EvalProviderENUM.GEMINI, 'gemini-helium', true],
    [EvalProviderENUM.GEMINI, 'gemini-4-carbon', true],
    [EvalProviderENUM.GEMINI, 'gemini-3.5-flash-lite', true],
    [EvalProviderENUM.GEMINI, 'gemini-1.5-pro', false],
  ])('for %s %s is %s', (provider, modelId, expected) => {
    expect(omitsSamplingParams(provider, modelId)).toBe(expected);
  });

  it('never omits for Ollama (local)', () => {
    expect(omitsSamplingParams(EvalProviderENUM.OLLAMA, 'llama3.1:8b')).toBe(
      false,
    );
  });
});

describe('rejectsForcedToolChoice', () => {
  it.each([
    ['claude-fable-5-2', true],
    ['claude-opus-5-6', true],
    ['claude-sonnet-5-6', true],
    ['claude-haiku-5-5', false],
    ['claude-opus-5', false],
    ['claude-sonnet-4-6', false],
  ])('for %s is %s', (modelId, expected) => {
    expect(rejectsForcedToolChoice(modelId)).toBe(expected);
  });
});
