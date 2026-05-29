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
});
