import { EvalTypeENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-type.enum';

/**
 * Eval types whose output is free-form TEXT (judged by an LLM), not JSON.
 * Single source of truth so the "don't parse output as JSON" branch and any
 * other text-vs-JSON decision can't drift apart — a future text type only has
 * to be added here. (H15.)
 */
export const TEXT_EVAL_TYPES: ReadonlySet<EvalTypeENUM> = new Set([
  EvalTypeENUM.RUBRIC,
  EvalTypeENUM.TEXT_CLOSE,
]);

/** Eval types that ask the LLM judge, a second paid call per cell. */
const JUDGED_EVAL_TYPES: ReadonlySet<EvalTypeENUM> = new Set([
  EvalTypeENUM.JSON_REQUIRED_CLOSE,
  EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE,
  ...TEXT_EVAL_TYPES,
]);

export const usesJudge = (t: EvalTypeENUM): boolean => JUDGED_EVAL_TYPES.has(t);

export const isTextEval = (t: EvalTypeENUM): boolean => TEXT_EVAL_TYPES.has(t);
