import { EvalTypeENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { TEXT_EVAL_TYPES, isTextEval, usesJudge } from './eval-type.util.js';

describe('eval-type.util', () => {
  it('classifies text and judged eval types accurately', () => {
    expect(TEXT_EVAL_TYPES.has(EvalTypeENUM.RUBRIC)).toBe(true);
    expect(TEXT_EVAL_TYPES.has(EvalTypeENUM.TEXT_CLOSE)).toBe(true);
    expect(isTextEval(EvalTypeENUM.RUBRIC)).toBe(true);
    expect(isTextEval(EvalTypeENUM.TEXT_CLOSE)).toBe(true);
    expect(isTextEval(EvalTypeENUM.JSON_EXACT)).toBe(false);

    expect(usesJudge(EvalTypeENUM.RUBRIC)).toBe(true);
    expect(usesJudge(EvalTypeENUM.TEXT_CLOSE)).toBe(true);
    expect(usesJudge(EvalTypeENUM.JSON_REQUIRED_CLOSE)).toBe(true);
    expect(usesJudge(EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE)).toBe(true);
    expect(usesJudge(EvalTypeENUM.JSON_EXACT)).toBe(false);
  });
});
