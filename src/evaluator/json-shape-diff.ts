import { isPlainObject, jsonDeepEqual } from './json-deep-equal.js';

export interface ShapeDiffResult {
  missingKeys: string[];
  extraKeys: string[];
  diffPaths: string[];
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
    } else if (isPlainObject(expected[k]) !== isPlainObject(actual[k])) {
      // EVALSVC-BUG-004: a type mismatch at this node (one side is a plain
      // object, the other a scalar/array) previously fell only into
      // diffPaths, which schemaOnly/exactShapeClose deliberately ignore (they
      // gate purely on missingKeys/extraKeys). Record it as missing/extra of
      // the object side's own key set too — `path` itself always gets an
      // entry (so an empty nested object `{}` vs a scalar still registers),
      // plus each nested key for a more actionable diff.
      result.diffPaths.push(path);
      if (isPlainObject(expected[k])) {
        result.missingKeys.push(path);
        for (const nestedKey of Object.keys(expected[k])) {
          result.missingKeys.push(`${path}.${nestedKey}`);
        }
      } else {
        result.extraKeys.push(path);
        for (const nestedKey of Object.keys(
          actual[k] as Record<string, unknown>,
        )) {
          result.extraKeys.push(`${path}.${nestedKey}`);
        }
      }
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
