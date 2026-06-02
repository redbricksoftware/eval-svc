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
 */
export const MAX_OUTPUT_TOKENS = 1024;
