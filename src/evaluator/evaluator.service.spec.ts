import { EvalTypeENUM } from '@kineticflux/shared-dto/enums/eval-type.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-cell-status.enum';
import { EvaluatorService } from './evaluator.service.js';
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
          judgePromptOverride: 'Output must state the invoice amount.',
          capturedToolName: 'eval',
        }),
      );
    });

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
