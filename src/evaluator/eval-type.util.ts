import { EvalTypeENUM } from '@kineticflux/shared-dto/enums/eval-type.enum';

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

export const isTextEval = (t: EvalTypeENUM): boolean => TEXT_EVAL_TYPES.has(t);
