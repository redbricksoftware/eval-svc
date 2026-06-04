/**
 * Single source of truth for the per-cell output-token cap (L5).
 *
 * The Anthropic Messages API REQUIRES a `max_tokens`, so the Anthropic driver
 * applies this value directly. OpenAI's Responses API and Gemini do not require
 * an explicit cap and intentionally leave it unset (the model's own default
 * applies); Ollama is local and unbounded. Because Anthropic is the only driver
 * that hard-caps output, this constant doubles as the conservative worst-case
 * output budget the cost estimator uses (`MAX_OUTPUT_TOKENS` re-exports it) so a
 * dry-run estimate never under-counts output relative to what a cell can emit.
 *
 * eval-svc-19 (NIT): MAX_OUTPUT_TOKENS is a HARD CAP for Anthropic (enforced
 * by the driver). For OpenAI and Gemini it is ONLY an estimate assumption used
 * by the dry-run ceiling guard — actual usage CAN exceed 1024 tokens for those
 * providers, so the ceiling may be slightly under-protective. The cost magnitude
 * per cell is small enough that this is acceptable; add max_output_tokens to
 * OpenAI/Gemini drivers if tighter enforcement is ever needed.
 */
export const MAX_OUTPUT_TOKENS = 1024;
