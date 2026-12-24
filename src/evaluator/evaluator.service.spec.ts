import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-type.enum';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-cell-status.enum';
import { EvaluatorService } from './evaluator.service.js';
import { rubricPrompt } from '../judge/default-judge-prompt.js';
import { JudgeService } from '../judge/judge.service.js';

const mockJudge = {
  judge: jest.fn(),
};

describe('EvaluatorService', () => {
  let service: EvaluatorService;

  beforeEach(() => {
    mockJudge.judge.mockReset();
    service = new EvaluatorService(mockJudge as unknown as JudgeService);
  });

  describe('JSON_EXACT', () => {
    it('passes on deep equal', async () => {
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_EXACT,
        expectedJson: { a: 1, b: { c: 2 } },
        capturedJson: { b: { c: 2 }, a: 1 }, // key order differs
        capturedOutput: null,
        expectedText: null,
        evalPrompt: null,
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.PASSED);
      expect(mockJudge.judge).not.toHaveBeenCalled();
    });

    it('fails on value diff', async () => {
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_EXACT,
        expectedJson: { a: 1 },
        capturedJson: { a: 2 },
        capturedOutput: null,
        expectedText: null,
        evalPrompt: null,
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
    });

    it('fails on extra key in actual', async () => {
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_EXACT,
        expectedJson: { a: 1 },
        capturedJson: { a: 1, b: 2 },
        capturedOutput: null,
        expectedText: null,
        evalPrompt: null,
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
    });
  });

  describe('JSON_SCHEMA_ONLY', () => {
    it('passes when all keys present with no extras', async () => {
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_SCHEMA_ONLY,
        expectedJson: { a: 1, b: 2 },
        capturedJson: { a: 99, b: 0 }, // values differ but keys match
        capturedOutput: null,
        expectedText: null,
        evalPrompt: null,
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.PASSED);
    });

    it('fails when extra key present', async () => {
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_SCHEMA_ONLY,
        expectedJson: { a: 1 },
        capturedJson: { a: 1, b: 2 },
        capturedOutput: null,
        expectedText: null,
        evalPrompt: null,
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
    });

    it('EVALSVC-BUG-004: fails when a nested-object field is replaced by a scalar', async () => {
      // Pre-fix, jsonShapeDiff only recorded this as a diffPath (which
      // schemaOnly deliberately ignores — it gates purely on
      // missingKeys/extraKeys), so a structurally different output PASSED.
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_SCHEMA_ONLY,
        expectedJson: { a: { b: 1 } },
        capturedJson: { a: 'some string' },
        capturedOutput: null,
        expectedText: null,
        evalPrompt: null,
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
    });

    it.each([['none'], [null], [[{ foo: 1 }]]])(
      'fails when a list of objects is replaced by %j (eval-svc-002-01)',
      async (items) => {
        const result = await service.evaluate({
          evalType: EvalTypeENUM.JSON_SCHEMA_ONLY,
          expectedJson: { items: [{ sku: 'A', qty: 1 }] },
          capturedJson: { items },
          capturedOutput: null,
          expectedText: null,
          evalPrompt: null,
        });
        expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
      },
    );
  });

  describe('JSON_REQUIRED_EXACT', () => {
    it('passes when required keys present with matching values; extras allowed', async () => {
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_REQUIRED_EXACT,
        expectedJson: { a: 1 },
        capturedJson: { a: 1, b: 999 },
        capturedOutput: null,
        expectedText: null,
        evalPrompt: null,
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.PASSED);
    });

    it('fails when required key value differs', async () => {
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_REQUIRED_EXACT,
        expectedJson: { a: 1 },
        capturedJson: { a: 2, b: 999 },
        capturedOutput: null,
        expectedText: null,
        evalPrompt: null,
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
    });
  });

  describe('JSON_REQUIRED_CLOSE', () => {
    it('calls judge when required keys present', async () => {
      mockJudge.judge.mockResolvedValue({ equivalent: true, reasoning: 'ok' });
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_REQUIRED_CLOSE,
        expectedJson: { a: 1 },
        capturedJson: { a: 'one', extra: 'x' },
        capturedOutput: null,
        expectedText: null,
        evalPrompt: 'Compare loosely',
      });
      expect(mockJudge.judge).toHaveBeenCalled();
      expect(result.status).toBe(EvalRunCellStatusENUM.PASSED);
    });

    it('fails without calling judge when required key missing', async () => {
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_REQUIRED_CLOSE,
        expectedJson: { a: 1, b: 2 },
        capturedJson: { a: 1 },
        capturedOutput: null,
        expectedText: null,
        evalPrompt: 'judge',
      });
      expect(mockJudge.judge).not.toHaveBeenCalled();
      expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
    });
  });

  describe('JSON_EXACT_SHAPE_CLOSE', () => {
    it('calls judge when shape matches exactly', async () => {
      mockJudge.judge.mockResolvedValue({
        equivalent: false,
        reasoning: 'different',
      });
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE,
        expectedJson: { a: 1 },
        capturedJson: { a: 'different' },
        capturedOutput: null,
        expectedText: null,
        evalPrompt: 'judge this',
      });
      expect(mockJudge.judge).toHaveBeenCalled();
      expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
    });

    it('fails without calling judge when shape has extras', async () => {
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE,
        expectedJson: { a: 1 },
        capturedJson: { a: 1, b: 2 },
        capturedOutput: null,
        expectedText: null,
        evalPrompt: 'judge',
      });
      expect(mockJudge.judge).not.toHaveBeenCalled();
      expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
    });

    it('EVALSVC-BUG-004: fails without calling judge when a nested shape is replaced by a scalar', async () => {
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE,
        expectedJson: { a: { b: 1 } },
        capturedJson: { a: 'some string' },
        capturedOutput: null,
        expectedText: null,
        evalPrompt: 'judge',
      });
      expect(mockJudge.judge).not.toHaveBeenCalled();
      expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
    });
  });

  describe('RUBRIC (was AGENT)', () => {
    it('judges captured output against the requirements with no gold (expected null)', async () => {
      mockJudge.judge.mockResolvedValue({
        equivalent: true,
        reasoning: 'all requirements satisfied',
      });
      const result = await service.evaluate({
        evalType: EvalTypeENUM.RUBRIC,
        expectedJson: null,
        expectedText: null,
        capturedJson: null,
        capturedOutput: 'The invoice total is $2400.',
        evalPrompt: 'Output must state the invoice amount.',
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.PASSED);
      expect(result.judgeVerdict).toBeTruthy();
      expect(mockJudge.judge).toHaveBeenCalledWith(
        expect.objectContaining({
          expected: null,
          actual: 'The invoice total is $2400.',
          judgePromptOverride: rubricPrompt(
            'Output must state the invoice amount.',
          ),
          capturedToolName: 'eval',
        }),
      );
    });

    it.each([
      EvalTypeENUM.RUBRIC,
      EvalTypeENUM.TEXT_CLOSE,
      EvalTypeENUM.JSON_REQUIRED_CLOSE,
      EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE,
    ])(
      'asks the judge it is given for %s (eval-svc-002-02)',
      async (evalType) => {
        const judge = { provider: EvalProviderENUM.OPENAI, modelId: 'priced' };
        mockJudge.judge.mockResolvedValue({
          equivalent: true,
          reasoning: 'ok',
        });
        await service.evaluate({
          evalType,
          expectedJson: { a: 1 },
          expectedText: 'x',
          evalPrompt: 'criteria',
          capturedJson: { a: 1 },
          capturedOutput: 'x',
          judge,
        });
        expect(mockJudge.judge).toHaveBeenCalledWith(
          expect.objectContaining({ judge }),
        );
      },
    );

    it('fails when the judge says requirements are not met', async () => {
      mockJudge.judge.mockResolvedValue({
        equivalent: false,
        reasoning: 'missing the benefits link',
      });
      const result = await service.evaluate({
        evalType: EvalTypeENUM.RUBRIC,
        expectedJson: null,
        expectedText: null,
        capturedJson: null,
        capturedOutput: 'Welcome aboard!',
        evalPrompt: 'Must include a benefits link.',
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
    });
  });

  describe('TEXT_CLOSE (new)', () => {
    it('judges captured output against the gold reference (expected = expectedText)', async () => {
      mockJudge.judge.mockResolvedValue({
        equivalent: true,
        reasoning: 'semantically equivalent',
      });
      const result = await service.evaluate({
        evalType: EvalTypeENUM.TEXT_CLOSE,
        expectedJson: null,
        expectedText: 'Smith, Jane',
        capturedJson: null,
        capturedOutput: 'Jane Smith',
        evalPrompt: null,
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.PASSED);
      expect(mockJudge.judge).toHaveBeenCalledWith(
        expect.objectContaining({
          expected: 'Smith, Jane',
          actual: 'Jane Smith',
          capturedToolName: 'eval',
        }),
      );
    });

    it('threads the optional evalPrompt through as the judge override', async () => {
      mockJudge.judge.mockResolvedValue({
        equivalent: false,
        reasoning: 'tone differs',
      });
      const result = await service.evaluate({
        evalType: EvalTypeENUM.TEXT_CLOSE,
        expectedJson: null,
        expectedText: 'a friendly welcome email',
        capturedJson: null,
        capturedOutput: 'Read the manual.',
        evalPrompt: 'The tone must be friendly.',
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
      expect(mockJudge.judge).toHaveBeenCalledWith(
        expect.objectContaining({
          expected: 'a friendly welcome email',
          judgePromptOverride: 'The tone must be friendly.',
        }),
      );
    });

    it('falls back to the default text-close prompt when evalPrompt is null', async () => {
      mockJudge.judge.mockResolvedValue({ equivalent: true, reasoning: 'ok' });
      await service.evaluate({
        evalType: EvalTypeENUM.TEXT_CLOSE,
        expectedJson: null,
        expectedText: 'gold',
        capturedJson: null,
        capturedOutput: 'gold-ish',
        evalPrompt: null,
      });
      const call = (
        mockJudge.judge.mock.calls[0] as [{ judgePromptOverride: string }]
      )[0];
      expect(call.judgePromptOverride).toBeDefined();
      expect(call.judgePromptOverride).toContain('{{EXPECTED}}');
    });
  });

  describe('JUDGE_UNAVAILABLE mapping reads the structured flag (L11)', () => {
    it('maps errorCode JUDGE_UNAVAILABLE from verdict.unavailable, not the reasoning string', async () => {
      mockJudge.judge.mockResolvedValue({
        equivalent: false,
        unavailable: true,
        reasoning: 'JUDGE_UNAVAILABLE (PROVIDER_5XX): judge down',
      });
      const result = await service.evaluate({
        evalType: EvalTypeENUM.TEXT_CLOSE,
        expectedJson: null,
        expectedText: 'gold',
        capturedJson: null,
        capturedOutput: 'whatever',
        evalPrompt: null,
      });
      expect(result.errorCode).toBe('JUDGE_UNAVAILABLE');
    });

    it('does NOT map JUDGE_UNAVAILABLE when reasoning merely mentions it but the flag is unset', async () => {
      // A real fail whose reasoning text coincidentally contains the token must
      // not be misclassified — the old startsWith() sniff could have tripped.
      mockJudge.judge.mockResolvedValue({
        equivalent: false,
        reasoning: 'output did not match; JUDGE_UNAVAILABLE is not the issue',
      });
      const result = await service.evaluate({
        evalType: EvalTypeENUM.TEXT_CLOSE,
        expectedJson: null,
        expectedText: 'gold',
        capturedJson: null,
        capturedOutput: 'whatever',
        evalPrompt: null,
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
      expect(result.errorCode).toBeNull();
    });
  });

  // evaluatorser-1-4: the JUDGE_UNAVAILABLE→ERRORED mapping used to be covered
  // only through TEXT_CLOSE (verdictResult). These cover the two JSON+judge
  // types — which must ALSO still return their structural diffSummary alongside
  // the errorCode — and RUBRIC.
  describe('evaluatorser-1-4 — JUDGE_UNAVAILABLE→ERRORED on the JSON judge paths', () => {
    it('JSON_REQUIRED_CLOSE: ERRORED + JUDGE_UNAVAILABLE, diffSummary still returned', async () => {
      mockJudge.judge.mockResolvedValue({
        equivalent: false,
        unavailable: true,
        reasoning: 'JUDGE_UNAVAILABLE (PROVIDER_5XX): judge down',
      });
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_REQUIRED_CLOSE,
        expectedJson: { a: 1 },
        capturedJson: { a: 2, extra: 'x' },
        capturedOutput: null,
        expectedText: null,
        evalPrompt: 'judge',
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
      expect(result.errorCode).toBe('JUDGE_UNAVAILABLE');
      expect(result.diffSummary).not.toBeNull();
      expect(result.diffSummary?.diffPaths).toContain('a');
    });

    it('JSON_EXACT_SHAPE_CLOSE: ERRORED + JUDGE_UNAVAILABLE, diffSummary still returned', async () => {
      mockJudge.judge.mockResolvedValue({
        equivalent: false,
        unavailable: true,
        reasoning: 'JUDGE_UNAVAILABLE (PROVIDER_TIMEOUT): judge timed out',
      });
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE,
        expectedJson: { a: 1 },
        capturedJson: { a: 'different' },
        capturedOutput: null,
        expectedText: null,
        evalPrompt: 'judge',
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
      expect(result.errorCode).toBe('JUDGE_UNAVAILABLE');
      expect(result.diffSummary).not.toBeNull();
      expect(result.diffSummary?.diffPaths).toContain('a');
    });

    it('RUBRIC: ERRORED + JUDGE_UNAVAILABLE (no diff for a text eval)', async () => {
      mockJudge.judge.mockResolvedValue({
        equivalent: false,
        unavailable: true,
        reasoning: 'JUDGE_UNAVAILABLE (NO_VERDICT): judge did not call tool',
      });
      const result = await service.evaluate({
        evalType: EvalTypeENUM.RUBRIC,
        expectedJson: null,
        expectedText: null,
        capturedJson: null,
        capturedOutput: 'some output',
        evalPrompt: 'Must mention the total.',
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
      expect(result.errorCode).toBe('JUDGE_UNAVAILABLE');
      expect(result.diffSummary).toBeNull();
    });
  });

  // evaluatorser-1-2: a top-level array/scalar on either side used to FAIL with
  // diffSummary=null AND errorCode=null — indistinguishable from a content miss.
  describe('evaluatorser-1-2 — non-plain-object payloads are explainable', () => {
    const nonObjectTypes = [
      EvalTypeENUM.JSON_SCHEMA_ONLY,
      EvalTypeENUM.JSON_REQUIRED_EXACT,
      EvalTypeENUM.JSON_REQUIRED_CLOSE,
      EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE,
    ];

    it.each(nonObjectTypes)(
      '%s: array expectedJson FAILS with EXPECTED_NOT_OBJECT and never calls the judge',
      async (evalType) => {
        const result = await service.evaluate({
          evalType,
          expectedJson: [{ a: 1 }],
          capturedJson: { a: 1 },
          capturedOutput: null,
          expectedText: null,
          evalPrompt: 'judge',
        });
        expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
        expect(result.errorCode).toBe('EXPECTED_NOT_OBJECT');
        expect(mockJudge.judge).not.toHaveBeenCalled();
      },
    );

    it.each(nonObjectTypes)(
      '%s: array model output FAILS with CAPTURED_NOT_OBJECT and never calls the judge',
      async (evalType) => {
        const result = await service.evaluate({
          evalType,
          expectedJson: { a: 1 },
          capturedJson: [1, 2, 3],
          capturedOutput: null,
          expectedText: null,
          evalPrompt: 'judge',
        });
        expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
        expect(result.errorCode).toBe('CAPTURED_NOT_OBJECT');
        expect(mockJudge.judge).not.toHaveBeenCalled();
      },
    );

    it.each(nonObjectTypes)(
      '%s: scalar model output FAILS with CAPTURED_NOT_OBJECT',
      async (evalType) => {
        const result = await service.evaluate({
          evalType,
          expectedJson: { a: 1 },
          capturedJson: 42,
          capturedOutput: null,
          expectedText: null,
          evalPrompt: 'judge',
        });
        expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
        expect(result.errorCode).toBe('CAPTURED_NOT_OBJECT');
      },
    );

    it('reports EXPECTED_NOT_OBJECT (not CAPTURED_) when BOTH sides are non-objects — the test case is the root cause', async () => {
      const result = await service.evaluate({
        evalType: EvalTypeENUM.JSON_SCHEMA_ONLY,
        expectedJson: 'not an object',
        capturedJson: [1],
        capturedOutput: null,
        expectedText: null,
        evalPrompt: null,
      });
      expect(result.errorCode).toBe('EXPECTED_NOT_OBJECT');
    });

    it('JSON_EXACT still grades non-objects structurally (no guard, no errorCode)', async () => {
      // Negative control: JSON_EXACT compares by deep equality, which is
      // well-defined for arrays/scalars — it must NOT gain the guard.
      const passed = await service.evaluate({
        evalType: EvalTypeENUM.JSON_EXACT,
        expectedJson: [1, 2],
        capturedJson: [1, 2],
        capturedOutput: null,
        expectedText: null,
        evalPrompt: null,
      });
      expect(passed.status).toBe(EvalRunCellStatusENUM.PASSED);
      expect(passed.errorCode).toBeNull();
    });
  });

  // evaluatorser-1-1: '' evalPrompt survived the nullish-only `??`, so the judge
  // got a prompt with no grading criteria at all.
  describe('evaluatorser-1-1 — blank evalPrompt falls back to the default prompt', () => {
    it.each([
      ['empty string', ''],
      ['whitespace only', '   \n\t '],
    ])(
      'TEXT_CLOSE: %s evalPrompt uses DEFAULT_TEXT_CLOSE_PROMPT',
      async (_label, evalPrompt) => {
        mockJudge.judge.mockResolvedValue({
          equivalent: true,
          reasoning: 'ok',
        });
        await service.evaluate({
          evalType: EvalTypeENUM.TEXT_CLOSE,
          expectedJson: null,
          expectedText: 'gold',
          capturedJson: null,
          capturedOutput: 'gold-ish',
          evalPrompt,
        });
        const call = (
          mockJudge.judge.mock.calls[0] as [{ judgePromptOverride: string }]
        )[0];
        expect(call.judgePromptOverride).toContain('{{EXPECTED}}');
        expect(call.judgePromptOverride).toContain('{{ACTUAL}}');
      },
    );

    it('RUBRIC: whitespace-only evalPrompt uses DEFAULT_RUBRIC_PROMPT', async () => {
      mockJudge.judge.mockResolvedValue({ equivalent: true, reasoning: 'ok' });
      await service.evaluate({
        evalType: EvalTypeENUM.RUBRIC,
        expectedJson: null,
        expectedText: null,
        capturedJson: null,
        capturedOutput: 'some output',
        evalPrompt: '   ',
      });
      const call = (
        mockJudge.judge.mock.calls[0] as [{ judgePromptOverride: string }]
      )[0];
      expect(call.judgePromptOverride).toContain('requirements judge');
      expect(call.judgePromptOverride).toContain('{{ACTUAL}}');
    });
  });

  // evaluatorser-1-5: a drifted snapshot (Zod defaults a missing expectedText to
  // null) used to be graded against the literal string "null" — a silent misgrade.
  describe('evaluatorser-1-5 — TEXT_CLOSE with no gold reference is loud', () => {
    it.each([
      ['null', null],
      ['empty string', ''],
      ['whitespace only', '  '],
    ])(
      'ERRORS with MISSING_EXPECTED_TEXT when expectedText is %s',
      async (_label, expectedText) => {
        const result = await service.evaluate({
          evalType: EvalTypeENUM.TEXT_CLOSE,
          expectedJson: null,
          expectedText,
          capturedJson: null,
          capturedOutput: 'some output',
          evalPrompt: null,
        });
        expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
        expect(result.errorCode).toBe('MISSING_EXPECTED_TEXT');
        expect(mockJudge.judge).not.toHaveBeenCalled();
      },
    );
  });

  // evaluatorser-1-6: the worker passes capturedOutput=null straight through when
  // the model returns no textContent; judging it burned a paid call on "null".
  describe('evaluatorser-1-6 — no model output short-circuits before the judge', () => {
    it.each([
      ['null', null],
      ['empty string', ''],
      ['whitespace only', '\n  '],
    ])(
      'RUBRIC: FAILS with NO_MODEL_OUTPUT when capturedOutput is %s',
      async (_label, capturedOutput) => {
        const result = await service.evaluate({
          evalType: EvalTypeENUM.RUBRIC,
          expectedJson: null,
          expectedText: null,
          capturedJson: null,
          capturedOutput,
          evalPrompt: 'Must mention the total.',
        });
        expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
        expect(result.errorCode).toBe('NO_MODEL_OUTPUT');
        expect(mockJudge.judge).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['null', null],
      ['empty string', ''],
    ])(
      'TEXT_CLOSE: FAILS with NO_MODEL_OUTPUT when capturedOutput is %s',
      async (_label, capturedOutput) => {
        const result = await service.evaluate({
          evalType: EvalTypeENUM.TEXT_CLOSE,
          expectedJson: null,
          expectedText: 'gold',
          capturedJson: null,
          capturedOutput,
          evalPrompt: null,
        });
        expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
        expect(result.errorCode).toBe('NO_MODEL_OUTPUT');
        expect(mockJudge.judge).not.toHaveBeenCalled();
      },
    );

    it('a broken snapshot outranks missing output — TEXT_CLOSE with neither reports MISSING_EXPECTED_TEXT', async () => {
      const result = await service.evaluate({
        evalType: EvalTypeENUM.TEXT_CLOSE,
        expectedJson: null,
        expectedText: null,
        capturedJson: null,
        capturedOutput: null,
        evalPrompt: null,
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.ERRORED);
      expect(result.errorCode).toBe('MISSING_EXPECTED_TEXT');
    });

    it('still judges a whitespace-padded but non-empty output', async () => {
      // Negative control: the guard must not swallow real output.
      mockJudge.judge.mockResolvedValue({ equivalent: true, reasoning: 'ok' });
      const result = await service.evaluate({
        evalType: EvalTypeENUM.TEXT_CLOSE,
        expectedJson: null,
        expectedText: 'gold',
        capturedJson: null,
        capturedOutput: '  gold  ',
        evalPrompt: null,
      });
      expect(result.status).toBe(EvalRunCellStatusENUM.PASSED);
      expect(mockJudge.judge).toHaveBeenCalledWith(
        expect.objectContaining({ actual: '  gold  ' }),
      );
    });
  });

  describe('EVALSVC-BUG-019 — unknown evalType', () => {
    it('throws a descriptive error rather than resolving undefined', async () => {
      await expect(
        service.evaluate({
          // Simulate an enum member added to shared-dto ahead of a matching
          // case (or an old snapshot carrying a removed type).
          evalType: 'NOT_A_REAL_TYPE' as EvalTypeENUM,
          expectedJson: null,
          expectedText: null,
          evalPrompt: null,
          capturedJson: null,
          capturedOutput: null,
        }),
      ).rejects.toThrow(/unsupported evalType: NOT_A_REAL_TYPE/);
    });
  });
});
