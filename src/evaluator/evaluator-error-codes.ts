import type { DriverFinishReason } from '../llmMcpClient/types.js';

/**
 * Evaluator-produced `run_cells.errorCode` values that live in eval-svc rather
 * than in shared-dto's `EvalErrorCodeENUM`.
 *
 * Placement rule (evaluatorser-1-2/1-5/1-6): the column is a plain
 * `varchar(80)` and eval-svc-ui renders an unrecognized code verbatim
 * (`ModelResultRow.tsx` — `cell.errorCode ?? …`), so a code only needs to live
 * in shared-dto when the UI must BRANCH on it. `JUDGE_UNAVAILABLE` does (it
 * drives a distinct "judge down" panel), so it stays in `EvalErrorCodeENUM`;
 * these four are display-only diagnostics and follow the local-literal
 * convention already used by eval-cell.worker.ts (`INVALID_SNAPSHOT`,
 * `COST_CALC_UNAVAILABLE`) and llmMcpClient (`DriverErrorCode`). Promote a code
 * into `EvalErrorCodeENUM` if the UI ever needs to branch on it.
 */
export const EVALUATOR_ERROR_CODE = {
  /**
   * The test case's `expectedJson` is not a JSON object (top-level array,
   * scalar, or an object carrying a prototype-pollution own-key — see
   * `isPlainObject`). The key-set eval types cannot grade against it, so every
   * cell of the case fails. The case itself is the defect; `validateTestCaseInvariants`
   * now rejects this at write time, so a cell can only see it via a row created
   * before that check existed or a hand-edited snapshot.
   */
  EXPECTED_NOT_OBJECT: 'EXPECTED_NOT_OBJECT',

  /**
   * The model under test emitted valid JSON that is not an object (top-level
   * array or scalar). A genuine miss against a key-set eval type — the cell
   * FAILS, but the operator can tell it apart from a content mismatch.
   */
  CAPTURED_NOT_OBJECT: 'CAPTURED_NOT_OBJECT',

  /**
   * A TEXT_CLOSE cell reached the evaluator with no gold reference. The
   * invariant forbids this at write time, so it means a drifted/hand-edited
   * `testCaseSnapshot` (the worker's Zod schema defaults a missing
   * `expectedText` to null). ERRORED, not FAILED: nothing was graded.
   */
  MISSING_EXPECTED_TEXT: 'MISSING_EXPECTED_TEXT',

  /**
   * The model under test returned no text content (or whitespace only) for a
   * text eval. A real failure of the model — but graded without spending a
   * judge call on the literal string "null".
   */
  NO_MODEL_OUTPUT: 'NO_MODEL_OUTPUT',

  /**
   * The provider stopped the response at the output-token cap (finishReason
   * 'length'). The output is incomplete through no fault of the model's
   * mapping ability, so the cell is scored ERRORED (its own bucket, counted via
   * erroredCells) rather than FAILED — a genuine miss must not be conflated
   * with a truncation artifact.
   */
  MODEL_OUTPUT_TRUNCATED: 'MODEL_OUTPUT_TRUNCATED',

  /**
   * The provider (or its safety layer) refused to answer (finishReason
   * 'refusal'). Like truncation, this is not a graded mapping miss — scored
   * ERRORED, not FAILED.
   */
  MODEL_REFUSED: 'MODEL_REFUSED',
} as const;

export type EvaluatorErrorCode =
  (typeof EVALUATOR_ERROR_CODE)[keyof typeof EVALUATOR_ERROR_CODE];

/**
 * Maps a driver's normalized finishReason to the ERRORED-bucket errorCode for a
 * truncated ('length') or refused ('refusal') response, or `null` for any other
 * reason (a complete answer that STAYS graded PASSED/FAILED). The single seam
 * both the live cell worker and the dry-run CellLoop use to reclassify a
 * would-be FAILED outcome as ERRORED.
 */
export function truncationErrorCodeForFinishReason(
  reason: DriverFinishReason,
): EvaluatorErrorCode | null {
  if (reason === 'length') return EVALUATOR_ERROR_CODE.MODEL_OUTPUT_TRUNCATED;
  if (reason === 'refusal') return EVALUATOR_ERROR_CODE.MODEL_REFUSED;
  return null;
}
