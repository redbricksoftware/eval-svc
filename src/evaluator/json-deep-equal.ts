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
    if (expKeys.length !== actKeys.length) return false;
    return expKeys.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(act, k) &&
        jsonDeepEqual(exp[k], act[k]),
    );
  }

  return expected === actual;
}
