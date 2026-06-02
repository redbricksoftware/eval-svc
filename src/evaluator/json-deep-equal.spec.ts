import { jsonDeepEqual } from './json-deep-equal.js';

describe('jsonDeepEqual', () => {
  it('equal primitives', () => {
    expect(jsonDeepEqual(1, 1)).toBe(true);
    expect(jsonDeepEqual('a', 'a')).toBe(true);
    expect(jsonDeepEqual(null, null)).toBe(true);
    expect(jsonDeepEqual(true, false)).toBe(false);
    expect(jsonDeepEqual(1, 2)).toBe(false);
  });

  it('different types are not equal', () => {
    expect(jsonDeepEqual(1, '1')).toBe(false);
    expect(jsonDeepEqual(null, undefined)).toBe(false);
    expect(jsonDeepEqual({}, null)).toBe(false);
  });

  it('shallow equal objects', () => {
    expect(jsonDeepEqual({ a: 1, b: 2 }, { a: 1, b: 2 })).toBe(true);
  });

  it('object key order does not matter', () => {
    expect(jsonDeepEqual({ b: 2, a: 1 }, { a: 1, b: 2 })).toBe(true);
  });

  it('nested objects key-order-insensitive', () => {
    expect(jsonDeepEqual({ x: { b: 2, a: 1 } }, { x: { a: 1, b: 2 } })).toBe(
      true,
    );
  });

  it('extra key in actual is not equal', () => {
    expect(jsonDeepEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
  });

  it('missing key in actual is not equal', () => {
    expect(jsonDeepEqual({ a: 1, b: 2 }, { a: 1 })).toBe(false);
  });

  it('arrays are order-sensitive', () => {
    expect(jsonDeepEqual([1, 2, 3], [1, 2, 3])).toBe(true);
    expect(jsonDeepEqual([1, 2, 3], [3, 2, 1])).toBe(false);
  });

  it('nested arrays in objects', () => {
    expect(jsonDeepEqual({ a: [1, 2] }, { a: [1, 2] })).toBe(true);
    expect(jsonDeepEqual({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
  });

  it('does not treat a parsed __proto__ own-key as structural, and does not pollute (H14)', () => {
    const polluted = JSON.parse('{"__proto__":{"x":1}}') as Record<
      string,
      unknown
    >;
    // It must NOT be considered equal to {} (the __proto__ own-key is a real,
    // attacker-controlled key that is rejected, so the two differ).
    expect(jsonDeepEqual(polluted, {})).toBe(false);
    // And comparing must never have written onto Object.prototype.
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  it('rejects constructor / prototype own-keys as a hard mismatch (H14)', () => {
    const ctor = JSON.parse('{"constructor":{"y":1}}') as Record<
      string,
      unknown
    >;
    expect(jsonDeepEqual(ctor, { constructor: { y: 1 } })).toBe(false);
  });
});
