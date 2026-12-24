import { Injectable } from '@nestjs/common';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-type.enum';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-cell-status.enum';
import { EvalErrorCodeENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/evalErrorCode.enum';
import {
  JudgeRequest,
  JudgeService,
  JudgeVerdict,
} from '../judge/judge.service.js';
import {
  DEFAULT_RUBRIC_PROMPT,
  DEFAULT_TEXT_CLOSE_PROMPT,
  rubricPrompt,
} from '../judge/default-judge-prompt.js';
import { isPlainObject, jsonDeepEqual } from './json-deep-equal.js';
import { jsonShapeDiff, ShapeDiffResult } from './json-shape-diff.js';
import { EVALUATOR_ERROR_CODE } from './evaluator-error-codes.js';

export interface EvaluatorInput {
  evalType: EvalTypeENUM;
  expectedJson: unknown;
  expectedText: string | null;
  evalPrompt: string | null;
  capturedJson: unknown;
  capturedOutput: string | null;
  /** The judge that was priced with the run. */
  judge?: JudgeRequest['judge'];
}

export interface EvaluatorResult {
  // EVALSVC-BUG-003: ERRORED is a distinct outcome from a genuine FAILED
  // verdict — it means the JUDGE itself couldn't produce an answer (driver
  // error, no record_verdict call, malformed args), not that the model under
  // test got graded and lost.
  status:
    | EvalRunCellStatusENUM.PASSED
    | EvalRunCellStatusENUM.FAILED
    | EvalRunCellStatusENUM.ERRORED;
  judgeVerdict: JudgeVerdict | null;
  diffSummary: ShapeDiffResult | null;
  errorCode: string | null;
}

/**
 * True for a string carrying actual content. Blank-vs-absent is the same thing
 * everywhere in this file: a whitespace-only gold reference is no reference, a
 * whitespace-only evalPrompt is no grading criteria, and a whitespace-only model
 * output is nothing to grade.
 */
function hasContent(v: string | null | undefined): v is string {
  return typeof v === 'string' && v.trim() !== '';
}

/**
 * evaluatorser-1-6: the model under test produced nothing for a text eval. The
 * worker passes `result.textContent ?? null` straight through (there is no
 * JSON-parse guard on the text path, and it requests no tools, so an empty
 * textContent is the model's whole answer) — judging it spent a paid judge call
 * on the literal string "null" for an ambiguous verdict. FAILED, not ERRORED:
 * an empty answer is a real failure of the model, like the worker's own
 * MODEL_OUTPUT_INVALID_JSON.
 */
function noModelOutputResult(): EvaluatorResult {
  return {
    status: EvalRunCellStatusENUM.FAILED,
    judgeVerdict: null,
    diffSummary: null,
    errorCode: EVALUATOR_ERROR_CODE.NO_MODEL_OUTPUT,
  };
}

@Injectable()
export class EvaluatorService {
  constructor(private readonly judge: JudgeService) {}

  async evaluate(input: EvaluatorInput): Promise<EvaluatorResult> {
    const {
      evalType,
      expectedJson,
      expectedText,
      evalPrompt,
      capturedJson,
      capturedOutput,
      judge,
    } = input;

    switch (evalType) {
      case EvalTypeENUM.JSON_EXACT:
        return this.exact(expectedJson, capturedJson);

      case EvalTypeENUM.JSON_SCHEMA_ONLY:
        return this.schemaOnly(expectedJson, capturedJson);

      case EvalTypeENUM.JSON_REQUIRED_EXACT:
        return this.requiredExact(expectedJson, capturedJson);

      // evalPrompt is guaranteed non-null for these by validateTestCaseInvariants
      // (REQUIRES_JUDGE includes JSON_REQUIRED_CLOSE / JSON_EXACT_SHAPE_CLOSE).
      case EvalTypeENUM.JSON_REQUIRED_CLOSE:
        return this.requiredClose(
          expectedJson,
          capturedJson,
          evalPrompt!,
          judge,
        );

      case EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE:
        return this.exactShapeClose(
          expectedJson,
          capturedJson,
          evalPrompt!,
          judge,
        );

      // RUBRIC requires evalPrompt (the requirements checklist); the invariant
      // guarantees it, so the non-null assertion is safe here.
      case EvalTypeENUM.RUBRIC:
        return this.rubric(capturedOutput, evalPrompt!, judge);

      // TEXT_CLOSE requires expectedText (the gold reference); evalPrompt is
      // optional extra criteria, so it is NOT asserted non-null.
      //
      // evaluatorser-1-5: the old `expectedText!` was a lie the moment a
      // snapshot drifted — the worker's Zod schema defaults a missing field to
      // null, and renderJudgePrompt stringifies that into a fenced REFERENCE of
      // "null", so the judge systematically misgraded the cell with no error
      // signal. Fail loudly instead, matching the BUG-019 posture below.
      case EvalTypeENUM.TEXT_CLOSE:
        if (!hasContent(expectedText)) {
          return {
            status: EvalRunCellStatusENUM.ERRORED,
            judgeVerdict: null,
            diffSummary: null,
            errorCode: EVALUATOR_ERROR_CODE.MISSING_EXPECTED_TEXT,
          };
        }
        return this.textClose(expectedText, capturedOutput, evalPrompt, judge);

      // EVALSVC-BUG-019: exhaustiveness guard. TS narrows `evalType` to `never`
      // here today, but a shared-dto enum member added ahead of a matching case
      // (or an old run snapshot carrying a since-removed type) would otherwise
      // fall through and resolve this async fn to `undefined` — the worker then
      // throws on `evalResult.status`, surfacing as an opaque UNKNOWN_ERROR. Fail
      // with a descriptive message instead. (noFallthroughCasesInSwitch is off in
      // this package, so this default also protects future edits.)
      default: {
        const exhaustive: never = evalType;
        throw new Error(`unsupported evalType: ${String(exhaustive)}`);
      }
    }
  }

  private exact(expectedJson: unknown, capturedJson: unknown): EvaluatorResult {
    const equal = jsonDeepEqual(expectedJson, capturedJson);
    const diff =
      isPlainObject(expectedJson) && isPlainObject(capturedJson)
        ? jsonShapeDiff(expectedJson, capturedJson)
        : null;
    return {
      status: equal
        ? EvalRunCellStatusENUM.PASSED
        : EvalRunCellStatusENUM.FAILED,
      judgeVerdict: null,
      diffSummary: diff,
      errorCode: null,
    };
  }

  private schemaOnly(
    expectedJson: unknown,
    capturedJson: unknown,
  ): EvaluatorResult {
    // Key-set equality (recursive on objects) — no extras, no missing
    if (!isPlainObject(expectedJson) || !isPlainObject(capturedJson)) {
      return this.notPlainObjectResult(expectedJson);
    }
    const diff = jsonShapeDiff(expectedJson, capturedJson);
    const passed = diff.missingKeys.length === 0 && diff.extraKeys.length === 0;
    return {
      status: passed
        ? EvalRunCellStatusENUM.PASSED
        : EvalRunCellStatusENUM.FAILED,
      judgeVerdict: null,
      diffSummary: diff,
      errorCode: null,
    };
  }

  private requiredExact(
    expectedJson: unknown,
    capturedJson: unknown,
  ): EvaluatorResult {
    // Subset check: every expected key must exist with exact value; extras allowed
    if (!isPlainObject(expectedJson) || !isPlainObject(capturedJson)) {
      return this.notPlainObjectResult(expectedJson);
    }
    // Build diff but ignore extraKeys
    const diff = jsonShapeDiff(expectedJson, capturedJson);
    const passed = diff.missingKeys.length === 0 && diff.diffPaths.length === 0;
    return {
      status: passed
        ? EvalRunCellStatusENUM.PASSED
        : EvalRunCellStatusENUM.FAILED,
      judgeVerdict: null,
      diffSummary: diff,
      errorCode: null,
    };
  }

  private async requiredClose(
    expectedJson: unknown,
    capturedJson: unknown,
    evalPrompt: string,
    judge: JudgeRequest['judge'],
  ): Promise<EvaluatorResult> {
    // Required keys must exist; then judge compares values
    if (!isPlainObject(expectedJson) || !isPlainObject(capturedJson)) {
      return this.notPlainObjectResult(expectedJson);
    }
    const diff = jsonShapeDiff(expectedJson, capturedJson);
    if (diff.missingKeys.length > 0) {
      return {
        status: EvalRunCellStatusENUM.FAILED,
        judgeVerdict: null,
        diffSummary: diff,
        errorCode: null,
      };
    }
    const verdict = await this.callJudge(
      expectedJson,
      capturedJson,
      evalPrompt,
      judge,
    );
    // EVALSVC-BUG-003: an unavailable judge is an infrastructure error, not a
    // genuine FAILED verdict against the model under test. evaluatorser-1-3:
    // that mapping lives ONLY in verdictResult now — this arm just supplies the
    // structural diff it also has to report.
    return this.verdictResult(verdict, diff);
  }

  private async exactShapeClose(
    expectedJson: unknown,
    capturedJson: unknown,
    evalPrompt: string,
    judge: JudgeRequest['judge'],
  ): Promise<EvaluatorResult> {
    // Shape must match exactly (no extras, no missing), then judge compares values
    if (!isPlainObject(expectedJson) || !isPlainObject(capturedJson)) {
      return this.notPlainObjectResult(expectedJson);
    }
    const diff = jsonShapeDiff(expectedJson, capturedJson);
    if (diff.missingKeys.length > 0 || diff.extraKeys.length > 0) {
      return {
        status: EvalRunCellStatusENUM.FAILED,
        judgeVerdict: null,
        diffSummary: diff,
        errorCode: null,
      };
    }
    const verdict = await this.callJudge(
      expectedJson,
      capturedJson,
      evalPrompt,
      judge,
    );
    return this.verdictResult(verdict, diff);
  }

  /**
   * RUBRIC (H15) — grade the text output against a checklist of requirements.
   * There is no gold reference, so `expected` is null; the operator's evalPrompt
   * (the requirements) drives the judge, with the framing that says when they
   * pass. `DEFAULT_RUBRIC_PROMPT` is that framing alone, if no evalPrompt is supplied (the invariant requires one for RUBRIC,
   * so this fallback is defensive).
   */
  private async rubric(
    capturedOutput: string | null,
    evalPrompt: string,
    judge: JudgeRequest['judge'],
  ): Promise<EvaluatorResult> {
    if (!hasContent(capturedOutput)) return noModelOutputResult();
    const verdict = await this.judge.judge({
      expected: null,
      actual: capturedOutput,
      capturedToolName: 'eval',
      judge,
      judgePromptOverride: hasContent(evalPrompt)
        ? rubricPrompt(evalPrompt)
        : DEFAULT_RUBRIC_PROMPT,
    });
    return this.verdictResult(verdict);
  }

  /**
   * TEXT_CLOSE (H15) — judge the text output against a gold text reference. The
   * reference goes in the judge's `expected` slot; evalPrompt is optional extra
   * criteria. When omitted, `DEFAULT_TEXT_CLOSE_PROMPT` (which renders both the
   * REFERENCE and ACTUAL) is used.
   */
  private async textClose(
    expectedText: string,
    capturedOutput: string | null,
    evalPrompt: string | null,
    judge: JudgeRequest['judge'],
  ): Promise<EvaluatorResult> {
    if (!hasContent(capturedOutput)) return noModelOutputResult();
    const verdict = await this.judge.judge({
      expected: expectedText,
      actual: capturedOutput,
      capturedToolName: 'eval',
      judge,
      // evaluatorser-1-1: `??` let a persisted '' through as the ENTIRE prompt
      // template, so the judge saw the fenced values with zero criteria for what
      // counts as "close". A blank prompt is an absent prompt.
      judgePromptOverride: hasContent(evalPrompt)
        ? evalPrompt
        : DEFAULT_TEXT_CLOSE_PROMPT,
    });
    return this.verdictResult(verdict);
  }

  /**
   * evaluatorser-1-2: which side of a key-set comparison was not a JSON object.
   * Only ever called once `isPlainObject` has already rejected one of them, so
   * "expected is fine" implies the captured value is the offender.
   *
   * Stays FAILED (not ERRORED): a model emitting a top-level array IS a miss,
   * and the run counters must keep treating it as one. The errorCode is what
   * makes it debuggable in the UI.
   */
  private notPlainObjectResult(expectedJson: unknown): EvaluatorResult {
    return {
      status: EvalRunCellStatusENUM.FAILED,
      judgeVerdict: null,
      diffSummary: null,
      errorCode: isPlainObject(expectedJson)
        ? EVALUATOR_ERROR_CODE.CAPTURED_NOT_OBJECT
        : EVALUATOR_ERROR_CODE.EXPECTED_NOT_OBJECT,
    };
  }

  /**
   * The single verdict→status/errorCode mapping (evaluatorser-1-3 collapsed the
   * three copies). `diffSummary` is the structural diff the JSON+judge arms also
   * report; the pure-text arms have none.
   */
  private verdictResult(
    verdict: JudgeVerdict,
    diffSummary: ShapeDiffResult | null = null,
  ): EvaluatorResult {
    return {
      status: verdict.unavailable
        ? EvalRunCellStatusENUM.ERRORED
        : verdict.equivalent
          ? EvalRunCellStatusENUM.PASSED
          : EvalRunCellStatusENUM.FAILED,
      judgeVerdict: verdict,
      diffSummary,
      errorCode: verdict.unavailable
        ? EvalErrorCodeENUM.JUDGE_UNAVAILABLE
        : null,
    };
  }

  private async callJudge(
    expected: unknown,
    actual: unknown,
    evalPrompt: string,
    judge: JudgeRequest['judge'],
  ): Promise<JudgeVerdict> {
    return this.judge.judge({
      expected,
      actual,
      capturedToolName: 'eval',
      judge,
      judgePromptOverride: evalPrompt,
    });
  }
}
