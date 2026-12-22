import { Logger } from '@nestjs/common';
import { z } from 'zod';
import type { DriverFinishReason } from '../types.js';

// eval-svc-03-F4: a single static logger so a schema mismatch is surfaced
// (the "fail loudly" goal) instead of every driver silently zeroing token
// counts. Lives here, at the one parse seam, rather than threading the error
// through four driver call sites that all currently ignore it.
const schemaLog = new Logger('LlmResponseSchema');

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
  // Messages API `stop_reason`: end_turn | tool_use | max_tokens | stop_sequence
  // | refusal | pause_turn. Optional so an absent reason defaults to 'other'
  // rather than tripping the loud-fail schema.
  stop_reason: z.string().nullish(),
});
export type AnthropicResponse = z.infer<typeof AnthropicResponseSchema>;

/* ----- OpenAI (Responses API) ----- */
export const OpenAIResponseSchema = z.object({
  output_text: z.string().nullish(),
  usage: z
    .object({
      input_tokens: tokenNumber,
      output_tokens: tokenNumber,
      input_tokens_details: z.object({ cached_tokens: tokenNumber }).optional(),
    })
    .optional(),
  // Responses API expresses truncation/refusal via `status` ('completed' |
  // 'incomplete') + `incomplete_details.reason` ('max_output_tokens' |
  // 'content_filter'), NOT the Chat-Completions `finish_reason` vocabulary.
  status: z.string().nullish(),
  incomplete_details: z.object({ reason: z.string().nullish() }).nullish(),
  // A refusal is a content part of a `completed` message, with no output_text.
  output: z
    .array(
      z.object({
        content: z.array(z.object({ type: z.string() })).nullish(),
      }),
    )
    .nullish(),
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
        // Per-candidate finishReason: STOP | MAX_TOKENS | SAFETY | RECITATION
        // | OTHER. Optional so an absent reason defaults to 'other'.
        finishReason: z.string().nullish(),
      }),
    )
    .optional(),
  // Set, with no candidates, when the prompt itself was blocked.
  promptFeedback: z.object({ blockReason: z.string().nullish() }).nullish(),
  usageMetadata: z
    .object({
      promptTokenCount: tokenNumber,
      candidatesTokenCount: tokenNumber,
      // Billed as output but not part of candidatesTokenCount.
      thoughtsTokenCount: tokenNumber,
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
        // OpenAI-compatible /v1/chat/completions per-choice finish_reason:
        // stop | length | content_filter | tool_calls. (This endpoint returns
        // `finish_reason`, NOT the native /api/chat `done_reason`.)
        finish_reason: z.string().nullish(),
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

/** Cap the logged issue text so a huge/adversarial response can't bloat logs. */
const MAX_LOGGED_ISSUES_CHARS = 1000;

/**
 * Parse a provider response against its minimal schema. On a schema mismatch we
 * do NOT throw (a single renamed sibling field shouldn't fail the whole run);
 * instead we return an empty parse so the consumer reads zeros/empties — but the
 * mismatch is WARN-logged here (eval-svc-03-F4) so a provider field rename that
 * silently zeroes tokens/cost is surfaced rather than swallowed. Tool-call
 * extraction still runs against the raw object via the translator, so a tool
 * call is never lost to over-strict parsing.
 *
 * The optional `label` names the provider in the log line. Only the Zod issue
 * paths/messages are logged (never the raw response body, which can contain the
 * model's output), and they are length-bounded.
 */
export function safeParseResponse<T>(
  schema: z.ZodType<T>,
  raw: unknown,
  label?: string,
): { value: T | null; error: z.ZodError | null } {
  const result = schema.safeParse(raw);
  if (result.success) {
    return { value: result.data, error: null };
  }
  const issues = result.error.issues
    .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
    .join('; ')
    .slice(0, MAX_LOGGED_ISSUES_CHARS);
  schemaLog.warn(
    `${label ?? 'provider'} response did not match the expected schema — ` +
      `reading zeros/empties for the affected fields (possible field rename): ${issues}`,
  );
  return { value: null, error: result.error };
}

/* -------------------------------------------------------------------------- */
/* Normalized finish-reason mappers (eval-svc-local scoring signal).          */
/*                                                                            */
/* Each maps a provider's raw stop/finish reason to a DriverFinishReason.     */
/* An absent/unrecognized reason maps to 'other' (never crashes, and 'other'  */
/* never redirects a FAILED cell to ERRORED downstream).                      */
/* -------------------------------------------------------------------------- */

/** Anthropic Messages API `stop_reason`. */
export function anthropicFinishReason(
  r: AnthropicResponse | null,
): DriverFinishReason {
  switch (r?.stop_reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

/**
 * OpenAI Responses API — `incomplete_details.reason` wins (truncation/refusal);
 * otherwise a `completed` status is `tool_use` when the model emitted a
 * function call, else `stop`. `hasToolCall` is threaded from the driver because
 * tool calls live in the (untyped) `output` array, not this minimal schema.
 */
export function openaiFinishReason(
  r: OpenAIResponse | null,
  hasToolCall: boolean,
): DriverFinishReason {
  switch (r?.incomplete_details?.reason) {
    case 'max_output_tokens':
      return 'length';
    case 'content_filter':
      return 'refusal';
    default:
      break;
  }
  const refused = r?.output?.some((item) =>
    item.content?.some((part) => part.type === 'refusal'),
  );
  if (refused) return 'refusal';
  if (r?.status === 'completed') return hasToolCall ? 'tool_use' : 'stop';
  return 'other';
}

/** Gemini per-candidate `finishReason` (first candidate). */
export function geminiFinishReason(
  r: GeminiResponse | null,
): DriverFinishReason {
  if (r?.promptFeedback?.blockReason) return 'refusal';
  switch (r?.candidates?.[0]?.finishReason) {
    case 'STOP':
      return 'stop';
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'refusal';
    default:
      return 'other';
  }
}

/** Ollama OpenAI-compatible per-choice `finish_reason` (first choice). */
export function ollamaFinishReason(
  r: OllamaResponse | null,
): DriverFinishReason {
  switch (r?.choices?.[0]?.finish_reason) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'content_filter':
      return 'refusal';
    case 'tool_calls':
      return 'tool_use';
    default:
      return 'other';
  }
}
