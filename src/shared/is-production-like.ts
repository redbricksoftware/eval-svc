// The complete allowlist of environments that are NOT production-like.
export const NON_PRODUCTION_NODE_ENVS: readonly string[] = Object.freeze([
  'development',
  'test',
]);
const NON_PRODUCTION_SET = new Set(NON_PRODUCTION_NODE_ENVS);

/**
 * Returns true when the environment must be treated as production-like.
 *
 * FAIL-CLOSED CONTRACT: only a normalized (trim + lowercase) `development` or
 * `test` returns false. Every other value returns true — including unset,
 * empty, whitespace-only, `staging`, `production`, and typos.
 */
export function isProductionLike(
  nodeEnv: string | undefined = process.env.NODE_ENV,
): boolean {
  const normalized = nodeEnv?.trim().toLowerCase() ?? '';
  return !NON_PRODUCTION_SET.has(normalized);
}
