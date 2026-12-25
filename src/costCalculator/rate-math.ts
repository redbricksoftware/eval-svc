import type { RateRow } from './cost-rates.js';

/**
 * Shared pure cost math. Extracted so BOTH the static `LocalCostCalculator`
 * and the live `TokenSvcCostCalculator` compute identical numbers from a
 * resolved `RateRow` — the only thing that differs between them is WHERE the
 * rate comes from (hand-maintained table vs token-svc catalog), not the
 * arithmetic. Keep this side-effect-free and provider-agnostic.
 */

/**
 * Crude bytes→tokens heuristic for a pre-call ESTIMATE (we don't tokenize for
 * the dry-run guard). An over-estimate is intentional — the guard's job is to
 * refuse runaways, not to be exact.
 */
export const CHARS_PER_TOKEN_HEURISTIC = 4;

/** USD cost for an actual token usage against a resolved rate. */
export function costFromRate(
  rate: RateRow,
  tokens: { in: number; out: number; cached?: number },
): number {
  const cached = tokens.cached ?? 0;
  const inCost = (tokens.in / 1_000_000) * rate.inUsdPer1M;
  const outCost = (tokens.out / 1_000_000) * rate.outUsdPer1M;
  const cachedCost = rate.cachedUsdPer1M
    ? (cached / 1_000_000) * rate.cachedUsdPer1M
    : 0;
  return inCost + outCost + cachedCost;
}

/**
 * USD estimate from a prompt's character count + a worst-case output-token
 * budget. Never under-counts output (H13): callers pass `MAX_OUTPUT_TOKENS`.
 */
export function estimateFromRate(
  rate: RateRow,
  promptChars: number,
  outputTokens: number,
  extraInputTokens = 0,
): number {
  const inputTokens =
    Math.ceil(promptChars / CHARS_PER_TOKEN_HEURISTIC) + extraInputTokens;
  return (
    (inputTokens / 1_000_000) * rate.inUsdPer1M +
    (outputTokens / 1_000_000) * rate.outUsdPer1M
  );
}
