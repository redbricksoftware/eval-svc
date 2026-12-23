const DEFAULT_MAX_OUTPUT_TOKENS = 16_000;
/** OpenAI's Responses API refuses a smaller cap. */
const SMALLEST = 16;

/**
 * The most tokens one call may answer with, for every provider, so that all
 * models are compared under the same limit (eval-svc-004-02). A dry run
 * estimates with the same number, so no cell can cost more output than its
 * estimate. EVAL_MAX_OUTPUT_TOKENS changes it.
 *
 * Models think by default and their thinking counts towards the cap, so it
 * leaves room for both the thinking and the answer.
 */
export const MAX_OUTPUT_TOKENS: number = (() => {
  const n = Math.floor(Number(process.env.EVAL_MAX_OUTPUT_TOKENS));
  return Number.isFinite(n) && n >= SMALLEST ? n : DEFAULT_MAX_OUTPUT_TOKENS;
})();
