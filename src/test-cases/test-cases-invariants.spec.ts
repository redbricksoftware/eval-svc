import {
  validateTestCaseInvariants,
  InvariantError,
} from './test-cases-invariants.js';
import { EvalTypeENUM } from '@kineticflux/shared-dto/enums/eval-type.enum';

const base = {
  name: 'x',
  systemPrompt: 's',
  userPrompt: 'u',
  inputData: 'd',
  expectedText: null,
  models: [{ provider: 'ANTHROPIC', modelId: 'm' }],
};

describe('validateTestCaseInvariants', () => {
  describe('RUBRIC (was AGENT)', () => {
    it('RUBRIC must not have expectedJson', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.RUBRIC,
          expectedJson: { a: 1 },
          evalPrompt: 'p',
        }),
      ).toThrow(/expectedJson must be null when evalType is RUBRIC/);
    });

    it('RUBRIC must not have expectedText', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.RUBRIC,
          expectedJson: null,
          expectedText: 'gold',
          evalPrompt: 'p',
        }),
      ).toThrow(/expectedText must be null/);
    });

    it('RUBRIC requires evalPrompt', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.RUBRIC,
          expectedJson: null,
          evalPrompt: null,
        }),
      ).toThrow(/evalPrompt is required/);
    });

    it('RUBRIC passes when evalPrompt set and expectedJson/expectedText null', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.RUBRIC,
          expectedJson: null,
          evalPrompt: 'judge this',
        }),
      ).not.toThrow();
    });
  });

  describe('TEXT_CLOSE (new)', () => {
    it('requires expectedText', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.TEXT_CLOSE,
          expectedJson: null,
          expectedText: null,
          evalPrompt: null,
        }),
      ).toThrow(/expectedText is required when evalType is TEXT_CLOSE/);
    });

    it('forbids expectedJson', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.TEXT_CLOSE,
          expectedJson: { a: 1 },
          expectedText: 'gold',
          evalPrompt: null,
        }),
      ).toThrow(/expectedJson must be null when evalType is TEXT_CLOSE/);
    });

    it('passes with expectedText set and evalPrompt omitted (optional)', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.TEXT_CLOSE,
          expectedJson: null,
          expectedText: 'Smith, Jane',
          evalPrompt: null,
        }),
      ).not.toThrow();
    });

    it('passes with expectedText and an optional evalPrompt for extra criteria', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.TEXT_CLOSE,
          expectedJson: null,
          expectedText: 'a sample welcome email',
          evalPrompt: 'also require a benefits link',
        }),
      ).not.toThrow();
    });
  });

  describe('JSON_* types forbid expectedText', () => {
    it('JSON_EXACT must not have expectedText', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_EXACT,
          expectedJson: { a: 1 },
          expectedText: 'gold',
          evalPrompt: null,
        }),
      ).toThrow(/expectedText must be null/);
    });
  });

  it('JSON_EXACT requires expectedJson, evalPrompt optional', () => {
    expect(() =>
      validateTestCaseInvariants({
        ...base,
        evalType: EvalTypeENUM.JSON_EXACT,
        expectedJson: null,
        evalPrompt: null,
      }),
    ).toThrow(/expectedJson is required/);
    expect(() =>
      validateTestCaseInvariants({
        ...base,
        evalType: EvalTypeENUM.JSON_EXACT,
        expectedJson: {},
        evalPrompt: null,
      }),
    ).not.toThrow();
  });

  it('JSON_SCHEMA_ONLY requires expectedJson', () => {
    expect(() =>
      validateTestCaseInvariants({
        ...base,
        evalType: EvalTypeENUM.JSON_SCHEMA_ONLY,
        expectedJson: null,
        evalPrompt: null,
      }),
    ).toThrow(/expectedJson is required/);
  });

  it('JSON_REQUIRED_EXACT requires expectedJson', () => {
    expect(() =>
      validateTestCaseInvariants({
        ...base,
        evalType: EvalTypeENUM.JSON_REQUIRED_EXACT,
        expectedJson: null,
        evalPrompt: null,
      }),
    ).toThrow(/expectedJson is required/);
  });

  it('JSON_REQUIRED_CLOSE requires both', () => {
    expect(() =>
      validateTestCaseInvariants({
        ...base,
        evalType: EvalTypeENUM.JSON_REQUIRED_CLOSE,
        expectedJson: {},
        evalPrompt: null,
      }),
    ).toThrow(/evalPrompt is required/);

    expect(() =>
      validateTestCaseInvariants({
        ...base,
        evalType: EvalTypeENUM.JSON_REQUIRED_CLOSE,
        expectedJson: null,
        evalPrompt: 'judge',
      }),
    ).toThrow(/expectedJson is required/);

    expect(() =>
      validateTestCaseInvariants({
        ...base,
        evalType: EvalTypeENUM.JSON_REQUIRED_CLOSE,
        expectedJson: {},
        evalPrompt: 'judge',
      }),
    ).not.toThrow();
  });

  it('JSON_EXACT_SHAPE_CLOSE requires both', () => {
    expect(() =>
      validateTestCaseInvariants({
        ...base,
        evalType: EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE,
        expectedJson: {},
        evalPrompt: null,
      }),
    ).toThrow(/evalPrompt is required/);
  });

  it('models length >= 1', () => {
    expect(() =>
      validateTestCaseInvariants({
        ...base,
        models: [],
        evalType: EvalTypeENUM.JSON_EXACT,
        expectedJson: {},
        evalPrompt: null,
      }),
    ).toThrow(/models/);
  });

  it('throws InvariantError with correct field', () => {
    let caught: unknown;
    try {
      validateTestCaseInvariants({
        ...base,
        evalType: EvalTypeENUM.RUBRIC,
        expectedJson: { x: 1 },
        evalPrompt: 'p',
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(InvariantError);
    expect((caught as InvariantError).field).toBe('expectedJson');
  });
});
