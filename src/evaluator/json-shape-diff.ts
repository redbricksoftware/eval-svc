import { isPlainObject, jsonDeepEqual } from './json-deep-equal.js';

export interface ShapeDiffResult {
  missingKeys: string[];
  extraKeys: string[];
  diffPaths: string[];
}

type Kind = 'object' | 'array' | 'value';

function kindOf(v: unknown): Kind {
  if (Array.isArray(v)) return 'array';
  return isPlainObject(v) ? 'object' : 'value';
}

/** The path itself, so that an empty `{}` or `[]` registers too, and the keys of an object. */
function pathsOf(node: unknown, path: string): string[] {
  return isPlainObject(node)
    ? [path, ...Object.keys(node).map((k) => `${path}.${k}`)]
    : [path];
}

function diffNode(
  expected: unknown,
  actual: unknown,
  path: string,
  result: ShapeDiffResult,
): void {
  const kind = kindOf(expected);
  if (kind !== kindOf(actual)) {
    // EVALSVC-BUG-004, eval-svc-002-01: another kind of node is a difference in
    // structure, not only in value: schemaOnly/exactShapeClose look at
    // missingKeys/extraKeys alone. A structure that is not there is missing; one
    // in place of a value is extra.
    result.diffPaths.push(path);
    if (kind === 'value') result.extraKeys.push(...pathsOf(actual, path));
    else result.missingKeys.push(...pathsOf(expected, path));
  } else if (isPlainObject(expected) && isPlainObject(actual)) {
    diffObject(expected, actual, path, result);
  } else if (!jsonDeepEqual(expected, actual)) {
    result.diffPaths.push(path);
    if (Array.isArray(expected) && Array.isArray(actual)) {
      diffElements(expected, actual, path, result);
    }
  }
}

function diffObject(
  expected: Record<string, unknown>,
  actual: Record<string, unknown>,
  prefix: string,
  result: ShapeDiffResult,
): void {
  for (const k of Object.keys(expected)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (Object.prototype.hasOwnProperty.call(actual, k)) {
      diffNode(expected[k], actual[k], path, result);
    } else {
      result.missingKeys.push(path);
    }
  }
  for (const k of Object.keys(actual)) {
    if (!Object.prototype.hasOwnProperty.call(expected, k)) {
      result.extraKeys.push(prefix ? `${prefix}.${k}` : k);
    }
  }
}

/**
 * The structure of the elements. How many there are and in which order is a
 * matter of value, which the path of the array already says. So an element has
 * to look like the one in its place or like any other that was expected, and is
 * reported against the most similar one.
 */
function diffElements(
  expected: unknown[],
  actual: unknown[],
  path: string,
  result: ShapeDiffResult,
): void {
  if (expected.length === 0) return;
  // One of each shape: a long list is compared with a few elements only.
  const shapes = [
    ...new Map(expected.map((element) => [shapeOf(element), element])).values(),
  ];
  actual.forEach((element, i) => {
    const candidates = i < expected.length ? [expected[i], ...shapes] : shapes;
    let best: ShapeDiffResult | undefined;
    for (const candidate of candidates) {
      const found = emptyResult();
      diffNode(candidate, element, `${path}[${i}]`, found);
      if (!best || isCloser(found, best)) best = found;
      if (best.missingKeys.length + best.extraKeys.length === 0) break;
    }
    for (const key of best!.missingKeys) result.missingKeys.push(key);
    for (const key of best!.extraKeys) result.extraKeys.push(key);
  });
}

function isCloser(a: ShapeDiffResult, b: ShapeDiffResult): boolean {
  return (
    a.missingKeys.length + a.extraKeys.length <
    b.missingKeys.length + b.extraKeys.length
  );
}

/** The same text for two nodes that differ in values only. */
function shapeOf(node: unknown): string {
  if (Array.isArray(node)) {
    return `[${[...new Set(node.map(shapeOf))].sort().join()}]`;
  }
  if (!isPlainObject(node)) return '';
  const keys = Object.keys(node).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${shapeOf(node[k])}`).join()}}`;
}

function emptyResult(): ShapeDiffResult {
  return { missingKeys: [], extraKeys: [], diffPaths: [] };
}

/**
 * Returns structural diff between expected and actual JSON objects.
 * - missingKeys: paths present in expected but absent in actual.
 * - extraKeys: paths present in actual but absent in expected.
 * - diffPaths: paths present in both but with different values. An array is one
 *   path; what differs in the structure of its elements is in the other two,
 *   e.g. `items[1].sku`.
 */
export function jsonShapeDiff(
  expected: unknown,
  actual: unknown,
): ShapeDiffResult {
  const result = emptyResult();

  if (!isPlainObject(expected) || !isPlainObject(actual)) {
    // If either is not a plain object, treat as a direct comparison
    if (!jsonDeepEqual(expected, actual)) {
      result.diffPaths.push('');
    }
    return result;
  }

  diffObject(expected, actual, '', result);
  return result;
}
