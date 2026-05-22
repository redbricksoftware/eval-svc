import { EvalTypeENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-type.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-cell-status.enum';
import { EvaluatorService } from './evaluator.service';
import { JudgeService } from '../judge/judge.service';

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
        evalPrompt: 'judge',
      });
      expect(mockJudge.judge).not.toHaveBeenCalled();
      expect(result.status).toBe(EvalRunCellStatusENUM.FAILED);
    });
  });

  describe('AGENT', () => {
    it('calls judge with captured output and eval prompt', async () => {
      mockJudge.judge.mockResolvedValue({
        equivalent: true,
        reasoning: 'good',
      });
      const result = await service.evaluate({
        evalType: EvalTypeENUM.AGENT,
        expectedJson: null,
        capturedJson: null,
        capturedOutput: 'The invoice total is $2400.',
        evalPrompt: 'Did the agent correctly identify the invoice amount?',
      });
      expect(mockJudge.judge).toHaveBeenCalled();
      expect(result.status).toBe(EvalRunCellStatusENUM.PASSED);
      expect(result.judgeVerdict).toBeTruthy();
    });
  });
});
