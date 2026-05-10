import { applyMatcher, MatcherInput, MatcherOutcome } from './matchers';
import { EvalMatcherENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-matcher.enum';

const base: Omit<MatcherInput, 'matcher'> = {
  actual: undefined,
  expected: undefined,
  values: undefined,
  pattern: undefined,
  flags: undefined,
  jsonPathExpression: undefined,
  rootActual: {},
};

describe('applyMatcher', () => {
  describe('EQUALS', () => {
    it('passes on deep-equal primitives', () => {
      expect(
        applyMatcher({
          ...base,
          matcher: EvalMatcherENUM.EQUALS,
          actual: 1,
          expected: 1,
        }).passed,
      ).toBe(true);
    });
    it('passes on deep-equal nested objects', () => {
      expect(
        applyMatcher({
          ...base,
          matcher: EvalMatcherENUM.EQUALS,
          actual: { a: [1, 2] },
          expected: { a: [1, 2] },
        }).passed,
      ).toBe(true);
    });
    it('fails on mismatch', () => {
      expect(
        applyMatcher({
          ...base,
          matcher: EvalMatcherENUM.EQUALS,
          actual: 1,
          expected: 2,
        }).passed,
      ).toBe(false);
    });
  });

  describe('CONTAINS', () => {
    it('substring on strings', () => {
      expect(
        applyMatcher({
          ...base,
          matcher: EvalMatcherENUM.CONTAINS,
          actual: 'hello world',
          expected: 'world',
        }).passed,
      ).toBe(true);
    });
    it('includes on arrays', () => {
      expect(
        applyMatcher({
          ...base,
          matcher: EvalMatcherENUM.CONTAINS,
          actual: [1, 2, 3],
          expected: 2,
        }).passed,
      ).toBe(true);
    });
    it('fails on type mismatch', () => {
      expect(
        applyMatcher({
          ...base,
          matcher: EvalMatcherENUM.CONTAINS,
          actual: 42,
          expected: 'x',
        }).passed,
      ).toBe(false);
    });
  });

  describe('REGEX', () => {
    it('matches with default flags', () => {
      expect(
        applyMatcher({
          ...base,
          matcher: EvalMatcherENUM.REGEX,
          actual: '2026-05-31',
          pattern: '^\\d{4}-\\d{2}-\\d{2}$',
        }).passed,
      ).toBe(true);
    });
    it('respects flags', () => {
      expect(
        applyMatcher({
          ...base,
          matcher: EvalMatcherENUM.REGEX,
          actual: 'HELLO',
          pattern: '^hello$',
          flags: 'i',
        }).passed,
      ).toBe(true);
    });
    it('fails on non-string actual', () => {
      expect(
        applyMatcher({
          ...base,
          matcher: EvalMatcherENUM.REGEX,
          actual: 42,
          pattern: '\\d+',
        }).passed,
      ).toBe(false);
    });
  });

  describe('ONE_OF', () => {
    it('passes when actual is in values', () => {
      expect(
        applyMatcher({
          ...base,
          matcher: EvalMatcherENUM.ONE_OF,
          actual: 'b',
          values: ['a', 'b', 'c'],
        }).passed,
      ).toBe(true);
    });
    it('fails when actual is not in values', () => {
      expect(
        applyMatcher({
          ...base,
          matcher: EvalMatcherENUM.ONE_OF,
          actual: 'z',
          values: ['a', 'b'],
        }).passed,
      ).toBe(false);
    });
    it('fails when values undefined', () => {
      expect(
        applyMatcher({ ...base, matcher: EvalMatcherENUM.ONE_OF, actual: 'a' })
          .passed,
      ).toBe(false);
    });
  });

  describe('JSONPATH_EQUALS', () => {
    it('runs JSONPath against rootActual and compares to expected', () => {
      const r = applyMatcher({
        ...base,
        matcher: EvalMatcherENUM.JSONPATH_EQUALS,
        rootActual: { items: [{ id: 1 }, { id: 2 }] },
        jsonPathExpression: '$.items[*].id',
        expected: [1, 2],
      });
      expect(r.passed).toBe(true);
    });
    it('fails when JSONPath result mismatches', () => {
      const r = applyMatcher({
        ...base,
        matcher: EvalMatcherENUM.JSONPATH_EQUALS,
        rootActual: { items: [{ id: 1 }] },
        jsonPathExpression: '$.items[*].id',
        expected: [1, 2],
      });
      expect(r.passed).toBe(false);
    });
  });

  it('returns LLM_JUDGE_DEFER for LLM_JUDGE (handled by validation service)', () => {
    expect(
      applyMatcher({ ...base, matcher: EvalMatcherENUM.LLM_JUDGE, actual: 'x' })
        .outcome,
    ).toBe(MatcherOutcome.LLM_JUDGE_DEFER);
  });
});
