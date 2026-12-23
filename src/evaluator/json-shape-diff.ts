import { isPlainObject, jsonDeepEqual } from './json-deep-equal.js';

export interface ShapeDiffResult {
  missingKeys: string[];
  extraKeys: string[];
  diffPaths: string[];
  /**
   * A list was too long to compare its elements with all that were expected:
   * they may be reported against one that is not the most similar.
   */
  truncated?: true;
}

/** With how many other elements one is compared that has the shape of none. */
const MAX_CANDIDATES = 20;
/**
 * How many comparisons of nodes the search for the most similar elements may
 * take in all: lists in lists multiply. After that, the one in its place counts.
 */
const MAX_COMPARISONS = 100_000;

/** The shapes of a list: one element of each, and which have the same keys. */
interface Shapes {
  byShape: Map<string, unknown>;
  byKeys: Map<string, unknown[]>;
}

/** What one call of `jsonShapeDiff` keeps, so that no node is described twice. */
class Search {
  comparisons = 0;
  private readonly shapes = new WeakMap<object, string>();
  private readonly lists = new WeakMap<unknown[], Shapes>();

  /** The same text for two nodes that differ in values only. */
  shapeOf(node: unknown): string {
    if (typeof node !== 'object' || node === null) return 'v';
    let shape = this.shapes.get(node);
    if (shape === undefined) {
      shape = this.describe(node);
      this.shapes.set(node, shape);
    }
    return shape;
  }

  shapesIn(list: unknown[]): Shapes {
    let found = this.lists.get(list);
    if (!found) {
      found = { byShape: new Map(), byKeys: new Map() };
      for (const element of list) {
        const shape = this.shapeOf(element);
        if (found.byShape.has(shape)) continue;
        found.byShape.set(shape, element);
        const keys = keysOf(element);
        const same = found.byKeys.get(keys);
        if (same) same.push(element);
        else found.byKeys.set(keys, [element]);
      }
      this.lists.set(list, found);
    }
    return found;
  }

  private describe(node: object): string {
    if (Array.isArray(node)) {
      const shapes = new Set(node.map((element) => this.shapeOf(element)));
      return `[${[...shapes].sort().join()}]`;
    }
    if (!isPlainObject(node)) return 'v';
    const keys = Object.keys(node).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${this.shapeOf(node[k])}`).join()}}`;
  }
}

/** The same text for two nodes of one kind that have the same keys. */
function keysOf(node: unknown): string {
  return isPlainObject(node)
    ? JSON.stringify(Object.keys(node).sort())
    : kindOf(node);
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
  search: Search,
): void {
  search.comparisons++;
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
    diffObject(expected, actual, path, result, search);
  } else if (!jsonDeepEqual(expected, actual)) {
    result.diffPaths.push(path);
    if (Array.isArray(expected) && Array.isArray(actual)) {
      diffElements(expected, actual, path, result, search);
    }
  }
}

function diffObject(
  expected: Record<string, unknown>,
  actual: Record<string, unknown>,
  prefix: string,
  result: ShapeDiffResult,
  search: Search,
): void {
  for (const k of Object.keys(expected)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (Object.prototype.hasOwnProperty.call(actual, k)) {
      diffNode(expected[k], actual[k], path, result, search);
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
  search: Search,
): void {
  if (expected.length === 0) return;
  const shapes = search.shapesIn(expected);
  const some = [...first(shapes.byShape.values(), MAX_CANDIDATES)];
  actual.forEach((element, i) => {
    if (shapes.byShape.has(search.shapeOf(element))) return;
    const alike = shapes.byKeys.get(keysOf(element)) ?? [];
    const others = new Set([...alike.slice(0, MAX_CANDIDATES), ...some]);
    const inPlace = i < expected.length ? expected[i] : expected[0];
    let best = emptyResult();
    diffNode(inPlace, element, `${path}[${i}]`, best, search);
    let compared = 0;
    for (const candidate of others) {
      if (isSameStructure(best) || search.comparisons > MAX_COMPARISONS) break;
      const found = emptyResult();
      diffNode(candidate, element, `${path}[${i}]`, found, search);
      if (isCloser(found, best)) best = found;
      compared++;
    }
    if (!isSameStructure(best) && compared < shapes.byShape.size) {
      result.truncated = true;
    }
    for (const key of best.missingKeys) result.missingKeys.push(key);
    for (const key of best.extraKeys) result.extraKeys.push(key);
    if (best.truncated) result.truncated = true;
  });
}

function* first<T>(items: Iterable<T>, count: number): Generator<T> {
  let left = count;
  for (const item of items) {
    if (left-- <= 0) return;
    yield item;
  }
}

function isSameStructure({ missingKeys, extraKeys }: ShapeDiffResult): boolean {
  return missingKeys.length + extraKeys.length === 0;
}

function isCloser(a: ShapeDiffResult, b: ShapeDiffResult): boolean {
  return (
    a.missingKeys.length + a.extraKeys.length <
    b.missingKeys.length + b.extraKeys.length
  );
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

  diffObject(expected, actual, '', result, new Search());
  return result;
}
