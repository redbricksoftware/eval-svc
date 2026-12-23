import { jsonShapeDiff } from './json-shape-diff.js';

describe('jsonShapeDiff', () => {
  it('identical objects — no diff', () => {
    const result = jsonShapeDiff({ a: 1, b: 2 }, { a: 1, b: 2 });
    expect(result.missingKeys).toHaveLength(0);
    expect(result.extraKeys).toHaveLength(0);
    expect(result.diffPaths).toHaveLength(0);
  });

  it('missing key in actual', () => {
    const result = jsonShapeDiff({ a: 1, b: 2 }, { a: 1 });
    expect(result.missingKeys).toContain('b');
    expect(result.extraKeys).toHaveLength(0);
  });

  it('extra key in actual', () => {
    const result = jsonShapeDiff({ a: 1 }, { a: 1, b: 2 });
    expect(result.extraKeys).toContain('b');
    expect(result.missingKeys).toHaveLength(0);
  });

  it('value differs — in diffPaths', () => {
    const result = jsonShapeDiff({ a: 1 }, { a: 2 });
    expect(result.diffPaths).toContain('a');
    expect(result.missingKeys).toHaveLength(0);
    expect(result.extraKeys).toHaveLength(0);
  });

  it('nested objects — dotted paths', () => {
    const result = jsonShapeDiff({ x: { a: 1, b: 2 } }, { x: { a: 1, b: 99 } });
    expect(result.diffPaths).toContain('x.b');
  });

  it('nested missing key', () => {
    const result = jsonShapeDiff({ x: { a: 1, b: 2 } }, { x: { a: 1 } });
    expect(result.missingKeys).toContain('x.b');
  });

  it('non-object values are compared directly', () => {
    const result = jsonShapeDiff({ a: [1, 2] }, { a: [1, 3] });
    expect(result.diffPaths).toContain('a');
  });

  describe('EVALSVC-BUG-004 — nested object-vs-scalar type mismatch', () => {
    it('a nested object replaced by a scalar registers as a missing key, not only a diffPath', () => {
      const result = jsonShapeDiff({ a: { b: 1 } }, { a: 'x' });
      // Pre-fix, both missingKeys and extraKeys stayed empty here (only
      // diffPaths got 'a'), so JSON_SCHEMA_ONLY's missingKeys/extraKeys-only
      // gate wrongly passed a structurally different output.
      expect(result.missingKeys).toContain('a');
      expect(result.missingKeys).toContain('a.b');
      expect(result.diffPaths).toContain('a');
    });

    it('a scalar replaced by a nested object registers as an extra key', () => {
      const result = jsonShapeDiff({ a: 'x' }, { a: { b: 1 } });
      expect(result.extraKeys).toContain('a');
      expect(result.extraKeys).toContain('a.b');
      expect(result.diffPaths).toContain('a');
    });

    it('an empty nested object replaced by a scalar still registers (no nested keys to enumerate)', () => {
      const result = jsonShapeDiff({ a: {} }, { a: 'x' });
      expect(result.missingKeys).toContain('a');
    });

    it('the mismatch is caught at a nested path, not just the root', () => {
      const result = jsonShapeDiff({ x: { a: { b: 1 } } }, { x: { a: 'x' } });
      expect(result.missingKeys).toContain('x.a');
      expect(result.missingKeys).toContain('x.a.b');
    });
  });

  describe('arrays (eval-svc-002-01)', () => {
    const expected = { items: [{ sku: 'A', qty: 1 }] };

    it.each([
      ['a scalar', 'none'],
      ['null', null],
      ['an object', { sku: 'A', qty: 1 }],
    ])('an array replaced by %s is missing', (_, items) => {
      const result = jsonShapeDiff(expected, { items });
      expect(result.missingKeys).toContain('items');
      expect(result.diffPaths).toEqual(['items']);
    });

    it('a scalar replaced by an array is extra', () => {
      const result = jsonShapeDiff({ a: 'x' }, { a: ['x'] });
      expect(result.extraKeys).toContain('a');
      expect(result.missingKeys).toHaveLength(0);
    });

    it('compares the keys of the objects in it', () => {
      const result = jsonShapeDiff(expected, {
        items: [{ sku: 'B', qty: 2 }, { foo: 1 }],
      });
      expect(result.missingKeys).toEqual(['items[1].sku', 'items[1].qty']);
      expect(result.extraKeys).toEqual(['items[1].foo']);
      expect(result.diffPaths).toEqual(['items']);
    });

    it('an element of another kind is a mismatch', () => {
      expect(jsonShapeDiff(expected, { items: ['A'] }).missingKeys).toEqual([
        'items[0]',
        'items[0].sku',
        'items[0].qty',
      ]);
      expect(
        jsonShapeDiff({ tags: ['a'] }, { tags: [{ name: 'a' }] }).extraKeys,
      ).toEqual(['tags[0]', 'tags[0].name']);
      expect(
        jsonShapeDiff({ rows: [[1, 2]] }, { rows: [1] }).missingKeys,
      ).toEqual(['rows[0]']);
    });

    it('goes into arrays of arrays', () => {
      const result = jsonShapeDiff(
        { rows: [[{ a: 1 }]] },
        { rows: [[{ b: 1 }]] },
      );
      expect(result.missingKeys).toEqual(['rows[0][0].a']);
      expect(result.extraKeys).toEqual(['rows[0][0].b']);
    });

    it('another length, order or value is a difference of value only', () => {
      const mixed = {
        items: [{ kind: 'card', last4: '1' }, { kind: 'cash' }],
      };
      for (const items of [
        [],
        [{ kind: 'cash' }],
        [{ kind: 'cash' }, { kind: 'card', last4: '2' }, { kind: 'cash' }],
      ]) {
        const result = jsonShapeDiff(mixed, { items });
        expect(result.missingKeys).toHaveLength(0);
        expect(result.extraKeys).toHaveLength(0);
        expect(result.diffPaths).toEqual(['items']);
      }
    });

    it('an empty expected array says nothing about its elements', () => {
      const result = jsonShapeDiff({ items: [] }, { items: [{ a: 1 }] });
      expect(result.missingKeys).toHaveLength(0);
      expect(result.extraKeys).toHaveLength(0);
      expect(result.diffPaths).toEqual(['items']);
    });

    describe('long lists of elements that are all different', () => {
      const rows = (n: number, key: (i: number) => object) => ({
        rows: Array.from({ length: n }, (_, i) => key(i)),
      });
      /** The service answers nobody while it compares. */
      const timed = (expected: unknown, actual: unknown) => {
        const start = performance.now();
        const result = jsonShapeDiff(expected, actual);
        return { result, ms: performance.now() - start };
      };

      it('finds the same shape anywhere in the list', () => {
        const n = 20_000;
        const { result, ms } = timed(
          rows(n, (i) => ({ [`k${i}`]: 1 })),
          rows(n, (i) => ({ [`k${n - 1 - i}`]: 2 })),
        );
        expect(result).toEqual({
          missingKeys: [],
          extraKeys: [],
          diffPaths: ['rows'],
        });
        expect(ms).toBeLessThan(2_000);
      });

      it('compares the others with a limited number, says so, and answers the same each time', () => {
        const expected = rows(20_000, (i) => ({ [`k${i}`]: 1 }));
        const actual = rows(20_000, (i) => ({ [`x${i}`]: 1 }));
        const { result, ms } = timed(expected, actual);
        expect(ms).toBeLessThan(2_000);
        expect(result.missingKeys).toHaveLength(20_000);
        expect(result.missingKeys[7]).toBe('rows[7].k7');
        expect(result.truncated).toBe(true);
        expect(jsonShapeDiff(expected, actual)).toEqual(result);
      });

      it('is not slower for lists in lists in lists', () => {
        const nest = (prefix: string, depth: number): unknown =>
          Array.from({ length: 6 }, (_, i) =>
            depth === 0
              ? { [`${prefix}${i}`]: 1 }
              : { list: nest(`${prefix}${i}_`, depth - 1) },
          );
        const { result, ms } = timed(
          { list: nest('k', 5) },
          { list: nest('x', 5) },
        );
        expect(ms).toBeLessThan(3_000);
        expect(result.truncated).toBe(true);
      });

      it('compares an element with those that have its keys first', () => {
        const expected = {
          rows: [
            ...Array.from({ length: 100 }, (_, i) => ({ [`k${i}`]: 1 })),
            { id: 1, tags: [] },
          ],
        };
        const result = jsonShapeDiff(expected, {
          rows: [{ id: 1, tags: ['a'] }],
        });
        expect(result.missingKeys).toEqual([]);
        expect(result.extraKeys).toEqual([]);
        expect(result.truncated).toBeUndefined();
      });
    });

    it('tells an empty list among the expected ones from a list of values', () => {
      for (const rows of [
        [[], [0]],
        [[0], []],
      ]) {
        // [] says nothing about elements, so it is the most similar one.
        const result = jsonShapeDiff({ rows }, { rows: [[{ a: 1 }]] });
        expect(result.extraKeys).toEqual([]);
      }
    });

    it('null for a scalar stays a difference of value', () => {
      const result = jsonShapeDiff({ a: 1 }, { a: null });
      expect(result.missingKeys).toHaveLength(0);
      expect(result.diffPaths).toEqual(['a']);
    });
  });
});
