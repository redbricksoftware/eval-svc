import {
  validateTestCaseInvariants,
  InvariantError,
} from './test-cases-invariants';
import { EvalTypeENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-type.enum';

const base = {
  name: 'x',
  systemPrompt: 's',
  userPrompt: 'u',
  inputData: 'd',
  models: [{ provider: 'ANTHROPIC', modelId: 'm' }],
};

describe('validateTestCaseInvariants', () => {
  it('AGENT must not have expectedJson', () => {
    expect(() =>
      validateTestCaseInvariants({
        ...base,
        evalType: EvalTypeENUM.AGENT,
        expectedJson: { a: 1 },
        evalPrompt: 'p',
      }),
    ).toThrow(/expectedJson must be null when evalType is AGENT/);
  });

  it('AGENT requires evalPrompt', () => {
    expect(() =>
      validateTestCaseInvariants({
        ...base,
        evalType: EvalTypeENUM.AGENT,
        expectedJson: null,
        evalPrompt: null,
      }),
    ).toThrow(/evalPrompt is required/);
  });

  it('AGENT passes when evalPrompt set and expectedJson null', () => {
    expect(() =>
      validateTestCaseInvariants({
        ...base,
        evalType: EvalTypeENUM.AGENT,
        expectedJson: null,
        evalPrompt: 'judge this',
      }),
    ).not.toThrow();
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
        evalType: EvalTypeENUM.AGENT,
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
