import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { omitsSamplingParams } from './sampling-params-policy.js';

describe('omitsSamplingParams', () => {
  describe('Anthropic — Opus 4.7+/Opus·Sonnet 5/Fable·Mythos 5 removed sampling params (400)', () => {
    it.each([
      'claude-opus-4-7',
      'claude-opus-4-8',
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-fable-5',
      'claude-mythos-5',
      'anthropic.claude-opus-5', // Bedrock-prefixed
    ])('omits for %s', (modelId) => {
      expect(omitsSamplingParams(EvalProviderENUM.ANTHROPIC, modelId)).toBe(
        true,
      );
    });

    it.each([
      'claude-opus-4-6',
      'claude-opus-4-5',
      'claude-opus-4-1',
      'claude-sonnet-4-6',
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
      'claude-3-opus-20240229',
      'claude-3-5-sonnet-20241022',
    ])('keeps for %s', (modelId) => {
      expect(omitsSamplingParams(EvalProviderENUM.ANTHROPIC, modelId)).toBe(
        false,
      );
    });
  });

  describe('OpenAI — reasoning models reject a non-default temperature', () => {
    it.each(['o1', 'o3-mini', 'o4-mini', 'gpt-5', 'gpt-5-mini', 'gpt-5.1'])(
      'omits for %s',
      (modelId) => {
        expect(omitsSamplingParams(EvalProviderENUM.OPENAI, modelId)).toBe(true);
      },
    );

    it.each(['gpt-4o', 'gpt-4.1', 'gpt-3.5-turbo', 'gpt-5-chat-latest'])(
      'keeps for %s',
      (modelId) => {
        expect(omitsSamplingParams(EvalProviderENUM.OPENAI, modelId)).toBe(
          false,
        );
      },
    );
  });

  describe('Gemini — 2.5 thinking + 3.x suite deprecate/400 sampling params', () => {
    it.each([
      'gemini-2.5-pro',
      'gemini-2.5-flash',
      'gemini-3-pro-preview',
      'gemini-3.5-flash',
    ])('omits for %s', (modelId) => {
      expect(omitsSamplingParams(EvalProviderENUM.GEMINI, modelId)).toBe(true);
    });

    it.each(['gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-2-pro'])(
      'keeps for %s',
      (modelId) => {
        expect(omitsSamplingParams(EvalProviderENUM.GEMINI, modelId)).toBe(
          false,
        );
      },
    );
  });

  it('never omits for Ollama (local)', () => {
    expect(omitsSamplingParams(EvalProviderENUM.OLLAMA, 'llama3.1:8b')).toBe(
      false,
    );
  });
});
