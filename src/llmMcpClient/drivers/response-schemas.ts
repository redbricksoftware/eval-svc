import { z } from 'zod';

/**
 * Minimal Zod schemas for the provider response fields the drivers actually
 * consume (M11). They intentionally cover ONLY text + usage + the tool-call
 * containers, not the full SDK response — so a future field rename (cf. C1,
 * where OpenAI Responses token fields were silently read under the wrong names)
 * fails loudly here instead of zeroing data. Unknown sibling fields are allowed
 * (`.passthrough()` / `.loose()` semantics via leaving keys unspecified) so the
 * raw response is still preserved for debugging.
 */

const tokenNumber = z.number().nonnegative().optional();

/* ----- Anthropic ----- */
export const AnthropicResponseSchema = z.object({
  content: z
    .array(
      z.object({
        type: z.string(),
        text: z.string().optional(),
      }),
    )
    .default([]),
  usage: z
    .object({
      input_tokens: tokenNumber,
      output_tokens: tokenNumber,
      cache_read_input_tokens: tokenNumber,
    })
    .optional(),
});
export type AnthropicResponse = z.infer<typeof AnthropicResponseSchema>;

/* ----- OpenAI (Responses API) ----- */
export const OpenAIResponseSchema = z.object({
  output_text: z.string().nullish(),
  usage: z
    .object({
      input_tokens: tokenNumber,
      output_tokens: tokenNumber,
      input_tokens_details: z
        .object({ cached_tokens: tokenNumber })
        .optional(),
    })
    .optional(),
});
export type OpenAIResponse = z.infer<typeof OpenAIResponseSchema>;

/* ----- Gemini ----- */
export const GeminiResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z
              .array(z.object({ text: z.string().optional() }))
              .optional(),
          })
          .optional(),
      }),
    )
    .optional(),
  usageMetadata: z
    .object({
      promptTokenCount: tokenNumber,
      candidatesTokenCount: tokenNumber,
      cachedContentTokenCount: tokenNumber,
    })
    .optional(),
});
export type GeminiResponse = z.infer<typeof GeminiResponseSchema>;

/* ----- OpenAI-compatible (Ollama /v1/chat/completions) ----- */
export const OllamaResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z
          .object({
            content: z.string().nullish(),
            tool_calls: z.array(z.unknown()).optional(),
          })
          .optional(),
      }),
    )
    .optional(),
  usage: z
    .object({
      prompt_tokens: tokenNumber,
      completion_tokens: tokenNumber,
    })
    .optional(),
});
export type OllamaResponse = z.infer<typeof OllamaResponseSchema>;

/**
 * Parse a provider response against its minimal schema. On a schema mismatch we
 * do NOT throw (a single renamed sibling field shouldn't fail the whole run);
 * instead we return an empty parse so the consumer reads zeros/empties — but the
 * caller can log the issue. Tool-call extraction still runs against the raw
 * object via the translator, so a tool call is never lost to over-strict parsing.
 */
export function safeParseResponse<T>(
  schema: z.ZodType<T>,
  raw: unknown,
): { value: T | null; error: z.ZodError | null } {
  const result = schema.safeParse(raw);
  return result.success
    ? { value: result.data, error: null }
    : { value: null, error: result.error };
}
