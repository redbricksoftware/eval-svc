import {
  validateTestCaseInvariants,
  InvariantError,
} from './test-cases-invariants.js';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-sdk/types';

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

  // evaluatorser-1-1 (write-time half): TEXT_CLOSE's evalPrompt is OPTIONAL, so
  // the REQUIRES_JUDGE blank-check deliberately skips it — but a PRESENT blank
  // string is never meaningful criteria, and it used to reach the judge as the
  // entire prompt template.
  describe('evaluatorser-1-1 — TEXT_CLOSE rejects a present-but-blank evalPrompt', () => {
    it.each([
      ['empty string', ''],
      ['whitespace only', '  \n '],
    ])('rejects %s', (_label, evalPrompt) => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.TEXT_CLOSE,
          expectedJson: null,
          expectedText: 'gold',
          evalPrompt,
        }),
      ).toThrow(/evalPrompt must not be blank when evalType is TEXT_CLOSE/);
    });

    it('still accepts an ABSENT evalPrompt (it is optional for TEXT_CLOSE)', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.TEXT_CLOSE,
          expectedJson: null,
          expectedText: 'gold',
          evalPrompt: null,
        }),
      ).not.toThrow();
    });

    it('reports the evalPrompt field on the InvariantError', () => {
      let caught: unknown;
      try {
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.TEXT_CLOSE,
          expectedJson: null,
          expectedText: 'gold',
          evalPrompt: '',
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(InvariantError);
      expect((caught as InvariantError).field).toBe('evalPrompt');
    });
  });

  // evaluatorser-1-2 (write-time half): these four types grade by key-set, so a
  // top-level array/scalar expectedJson can only ever fail every cell.
  describe('evaluatorser-1-2 — key-set eval types require an OBJECT expectedJson', () => {
    const keySetTypes = [
      EvalTypeENUM.JSON_SCHEMA_ONLY,
      EvalTypeENUM.JSON_REQUIRED_EXACT,
      EvalTypeENUM.JSON_REQUIRED_CLOSE,
      EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE,
    ];

    it.each(keySetTypes)('%s rejects a top-level array', (evalType) => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType,
          expectedJson: [{ a: 1 }],
          evalPrompt: 'judge',
        }),
      ).toThrow(/expectedJson must be a JSON object when evalType is/);
    });

    it.each(keySetTypes)('%s rejects a top-level scalar', (evalType) => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType,
          expectedJson: 'a string',
          evalPrompt: 'judge',
        }),
      ).toThrow(/expectedJson must be a JSON object when evalType is/);
    });

    it('rejects an expectedJson carrying a prototype-pollution own-key', () => {
      // isPlainObject (H14) treats these as non-objects, so the evaluator would
      // hard-FAIL every cell — reject at write time for the same reason.
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_SCHEMA_ONLY,
          expectedJson: JSON.parse('{"__proto__": {"a": 1}}'),
          evalPrompt: null,
        }),
      ).toThrow(/expectedJson must be a JSON object when evalType is/);
    });

    it('JSON_EXACT still accepts a top-level array (deep equality is well-defined there)', () => {
      // Negative control: JSON_EXACT is deliberately NOT in the guarded set.
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_EXACT,
          expectedJson: [1, 2, 3],
          evalPrompt: null,
        }),
      ).not.toThrow();
    });

    it.each(keySetTypes)('%s still accepts a plain object', (evalType) => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType,
          expectedJson: { a: 1 },
          evalPrompt: 'judge',
        }),
      ).not.toThrow();
    });

    it('reports the expectedJson field on the InvariantError', () => {
      let caught: unknown;
      try {
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_REQUIRED_EXACT,
          expectedJson: [1],
          evalPrompt: null,
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(InvariantError);
      expect((caught as InvariantError).field).toBe('expectedJson');
    });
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

  describe('output contract invariants', () => {
    it('accepts valid JSON schema with NATIVE enforcement', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_EXACT,
          expectedJson: { ok: true },
          evalPrompt: null,
          outputFormat: 'JSON' as never,
          outputSchema: {
            type: 'object',
            properties: { ok: { type: 'boolean' } },
          },
          outputEnforcement: 'NATIVE' as never,
        }),
      ).not.toThrow();
    });

    it('rejects non-JSON outputFormat on JSON eval types', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_REQUIRED_CLOSE,
          expectedJson: { ok: true },
          evalPrompt: 'check',
          outputFormat: 'XML' as never,
        }),
      ).toThrow(/outputFormat must be JSON/);
    });

    it('rejects non-object outputSchema', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_EXACT,
          expectedJson: { ok: true },
          evalPrompt: null,
          outputSchema: ['not', 'an', 'object'],
        }),
      ).toThrow(/outputSchema must be a JSON object/);
    });

    it('rejects NATIVE enforcement without outputSchema or with XML format', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_EXACT,
          expectedJson: { ok: true },
          evalPrompt: null,
          outputEnforcement: 'NATIVE' as never,
        }),
      ).toThrow(/outputSchema is required/);
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.RUBRIC,
          expectedJson: null,
          evalPrompt: 'check xml',
          outputFormat: 'XML' as never,
          outputSchema: { type: 'object' },
          outputEnforcement: 'NATIVE' as never,
        }),
      ).toThrow(/NATIVE enforcement is only supported/);
    });
  });

  describe('judge override invariants', () => {
    it('accepts paired judgeModelProvider and judgeModelId', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_REQUIRED_CLOSE,
          expectedJson: { ok: true },
          evalPrompt: 'check',
          judgeModelProvider: 'GEMINI' as never,
          judgeModelId: 'gemini-3.8-flash',
        }),
      ).not.toThrow();
    });

    it('rejects provider without modelId or modelId without provider', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_REQUIRED_CLOSE,
          expectedJson: { ok: true },
          evalPrompt: 'check',
          judgeModelProvider: 'GEMINI' as never,
          judgeModelId: null,
        }),
      ).toThrow(/judgeModelId is required/);
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_REQUIRED_CLOSE,
          expectedJson: { ok: true },
          evalPrompt: 'check',
          judgeModelProvider: null,
          judgeModelId: 'gemini-3.8-flash',
        }),
      ).toThrow(/judgeModelProvider is required/);
    });
  });

  describe('schedule trigger invariants', () => {
    it('accepts valid cron when scheduleEnabled is true', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_EXACT,
          expectedJson: { ok: true },
          evalPrompt: null,
          scheduleEnabled: true,
          scheduleCron: '0 */6 * * *',
        }),
      ).not.toThrow();
    });

    it('rejects missing or invalid cron when scheduleEnabled is true', () => {
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_EXACT,
          expectedJson: { ok: true },
          evalPrompt: null,
          scheduleEnabled: true,
          scheduleCron: '',
        }),
      ).toThrow(/scheduleCron is required/);
      expect(() =>
        validateTestCaseInvariants({
          ...base,
          evalType: EvalTypeENUM.JSON_EXACT,
          expectedJson: { ok: true },
          evalPrompt: null,
          scheduleEnabled: true,
          scheduleCron: 'not-a-cron',
        }),
      ).toThrow(/5 fields/);
    });
  });
});
