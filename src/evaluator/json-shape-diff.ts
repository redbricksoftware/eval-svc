import { hasDangerousKey, jsonDeepEqual } from './json-deep-equal.js';

export interface ShapeDiffResult {
  missingKeys: string[];
  extraKeys: string[];
  diffPaths: string[];
}

// H14: reject objects carrying prototype-pollution own-keys
// (__proto__/constructor/prototype) so the diff never recurses into them or
// emits an attacker-controlled key as a path string.
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return (
    v !== null &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    !hasDangerousKey(Object.keys(v))
  );
}

function diff(
  expected: Record<string, unknown>,
  actual: Record<string, unknown>,
  prefix: string,
  result: ShapeDiffResult,
): void {
  const expKeys = Object.keys(expected);
  const actKeys = Object.keys(actual);

  for (const k of expKeys) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (!Object.prototype.hasOwnProperty.call(actual, k)) {
      result.missingKeys.push(path);
    } else if (isPlainObject(expected[k]) && isPlainObject(actual[k])) {
      diff(expected[k], actual[k], path, result);
    } else if (!jsonDeepEqual(expected[k], actual[k])) {
      result.diffPaths.push(path);
    }
  }

  for (const k of actKeys) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (!Object.prototype.hasOwnProperty.call(expected, k)) {
      result.extraKeys.push(path);
    }
  }
}

/**
 * Returns structural diff between expected and actual JSON objects.
 * - missingKeys: paths present in expected but absent in actual.
 * - extraKeys: paths present in actual but absent in expected.
 * - diffPaths: paths present in both but with different values.
 */
export function jsonShapeDiff(
  expected: unknown,
  actual: unknown,
): ShapeDiffResult {
  const result: ShapeDiffResult = {
    missingKeys: [],
    extraKeys: [],
    diffPaths: [],
  };

  if (!isPlainObject(expected) || !isPlainObject(actual)) {
    // If either is not a plain object, treat as a direct comparison
    if (!jsonDeepEqual(expected, actual)) {
      result.diffPaths.push('');
    }
    return result;
  }

  diff(expected, actual, '', result);
  return result;
}
