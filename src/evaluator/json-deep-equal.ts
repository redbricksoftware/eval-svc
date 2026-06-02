/**
 * Own-keys that are never legitimate structural data in our JSON comparisons
 * and that a malicious payload uses for prototype-pollution gadgets (H14). We
 * treat any object carrying one of these as own-keys as a hard mismatch so the
 * comparators never recurse into attacker-controlled `__proto__`/`constructor`/
 * `prototype` chains.
 */
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function hasDangerousKey(keys: readonly string[]): boolean {
  return keys.some((k) => DANGEROUS_KEYS.has(k));
}

/**
 * True for a non-null, non-array object that carries NO prototype-pollution
 * own-key (H14). The single canonical definition — N6 deduped the identical
 * copies that lived in evaluator.service.ts and json-shape-diff.ts.
 */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return (
    v !== null &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    !hasDangerousKey(Object.keys(v))
  );
}

/**
 * Recursive deep equality for JSON values.
 * - Object key order is irrelevant.
 * - Array order is significant.
 */
export function jsonDeepEqual(expected: unknown, actual: unknown): boolean {
  if (expected === actual) return true;
  if (expected === null || actual === null) return expected === actual;
  if (typeof expected !== typeof actual) return false;

  if (Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) return false;
    return expected.every((item, i) => jsonDeepEqual(item, actual[i]));
  }

  if (Array.isArray(expected) || Array.isArray(actual)) return false;

  if (typeof expected === 'object' && typeof actual === 'object') {
    const exp = expected as Record<string, unknown>;
    const act = actual as Record<string, unknown>;
    const expKeys = Object.keys(exp);
    const actKeys = Object.keys(act);
    // H14: a dangerous own-key (e.g. a JSON.parse'd "__proto__"/"constructor")
    // is never structurally equal — reject rather than recurse into it.
    if (hasDangerousKey(expKeys) || hasDangerousKey(actKeys)) return false;
    if (expKeys.length !== actKeys.length) return false;
    return expKeys.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(act, k) &&
        jsonDeepEqual(exp[k], act[k]),
    );
  }

  return expected === actual;
}
