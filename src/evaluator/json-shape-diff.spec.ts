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
});
