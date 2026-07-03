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
      const result = jsonShapeDiff(
        { x: { a: { b: 1 } } },
        { x: { a: 'x' } },
      );
      expect(result.missingKeys).toContain('x.a');
      expect(result.missingKeys).toContain('x.a.b');
    });
  });
});
