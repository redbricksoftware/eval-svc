import {
  AnthropicResponseSchema,
  OpenAIResponseSchema,
  OllamaResponseSchema,
  GeminiResponseSchema,
  safeParseResponse,
} from './response-schemas.js';

describe('response-schemas', () => {
  it('parses an OpenAI Responses usage payload (the C1 field names)', () => {
    const { value, error } = safeParseResponse(OpenAIResponseSchema, {
      output_text: 'hi',
      usage: {
        input_tokens: 12,
        output_tokens: 7,
        input_tokens_details: { cached_tokens: 4 },
      },
    });
    expect(error).toBeNull();
    expect(value?.usage?.input_tokens).toBe(12);
    expect(value?.usage?.output_tokens).toBe(7);
    expect(value?.usage?.input_tokens_details?.cached_tokens).toBe(4);
  });

  it('flags a mismatched usage shape (e.g. the wrong Chat-Completions names) as an error', () => {
    // prompt_tokens is a string here → schema rejects (loud failure, not silent 0).
    const { value, error } = safeParseResponse(OpenAIResponseSchema, {
      usage: { input_tokens: 'not-a-number' },
    });
    expect(value).toBeNull();
    expect(error).not.toBeNull();
  });

  it('parses Anthropic content + usage', () => {
    const { value } = safeParseResponse(AnthropicResponseSchema, {
      content: [{ type: 'text', text: 'hello' }],
      usage: { input_tokens: 5, output_tokens: 2 },
    });
    expect(value?.content[0].text).toBe('hello');
    expect(value?.usage?.output_tokens).toBe(2);
  });

  it('parses Gemini candidates + usageMetadata', () => {
    const { value } = safeParseResponse(GeminiResponseSchema, {
      candidates: [{ content: { parts: [{ text: 'yo' }] } }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 },
    });
    expect(value?.candidates?.[0]?.content?.parts?.[0]?.text).toBe('yo');
    expect(value?.usageMetadata?.promptTokenCount).toBe(3);
  });

  it('parses Ollama choices + usage', () => {
    const { value } = safeParseResponse(OllamaResponseSchema, {
      choices: [{ message: { content: '{"ok":true}' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
    expect(value?.choices?.[0]?.message?.content).toBe('{"ok":true}');
    expect(value?.usage?.completion_tokens).toBe(5);
  });
});
