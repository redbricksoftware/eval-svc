import { Injectable } from '@nestjs/common';
import { EvalTypeENUM } from '@kineticflux/shared-dto/enums/eval-type.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-cell-status.enum';
import { EvalErrorCodeENUM } from '@kineticflux/shared-dto/enums/evalErrorCode.enum';
import { JudgeService, JudgeVerdict } from '../judge/judge.service.js';
import {
  DEFAULT_RUBRIC_PROMPT,
  DEFAULT_TEXT_CLOSE_PROMPT,
} from '../judge/default-judge-prompt.js';
import { isPlainObject, jsonDeepEqual } from './json-deep-equal.js';
import { jsonShapeDiff, ShapeDiffResult } from './json-shape-diff.js';

export interface EvaluatorInput {
  evalType: EvalTypeENUM;
  expectedJson: unknown;
  expectedText: string | null;
  evalPrompt: string | null;
  capturedJson: unknown;
  capturedOutput: string | null;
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
        return this.requiredClose(expectedJson, capturedJson, evalPrompt!);

      case EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE:
        return this.exactShapeClose(expectedJson, capturedJson, evalPrompt!);

      // RUBRIC requires evalPrompt (the requirements checklist); the invariant
      // guarantees it, so the non-null assertion is safe here.
      case EvalTypeENUM.RUBRIC:
        return this.rubric(capturedOutput, evalPrompt!);

      // TEXT_CLOSE requires expectedText (the gold reference); evalPrompt is
      // optional extra criteria, so it is NOT asserted non-null.
      case EvalTypeENUM.TEXT_CLOSE:
        return this.textClose(expectedText!, capturedOutput, evalPrompt);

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
      return {
        status: EvalRunCellStatusENUM.FAILED,
        judgeVerdict: null,
        diffSummary: null,
        errorCode: null,
      };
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
      return {
        status: EvalRunCellStatusENUM.FAILED,
        judgeVerdict: null,
        diffSummary: null,
        errorCode: null,
      };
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
  ): Promise<EvaluatorResult> {
    // Required keys must exist; then judge compares values
    if (!isPlainObject(expectedJson) || !isPlainObject(capturedJson)) {
      return {
        status: EvalRunCellStatusENUM.FAILED,
        judgeVerdict: null,
        diffSummary: null,
        errorCode: null,
      };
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
    );
    return {
      // EVALSVC-BUG-003: an unavailable judge is an infrastructure error, not
      // a genuine FAILED verdict against the model under test.
      status: verdict.unavailable
        ? EvalRunCellStatusENUM.ERRORED
        : verdict.equivalent
          ? EvalRunCellStatusENUM.PASSED
          : EvalRunCellStatusENUM.FAILED,
      judgeVerdict: verdict,
      diffSummary: diff,
      errorCode: verdict.unavailable
        ? EvalErrorCodeENUM.JUDGE_UNAVAILABLE
        : null,
    };
  }

  private async exactShapeClose(
    expectedJson: unknown,
    capturedJson: unknown,
    evalPrompt: string,
  ): Promise<EvaluatorResult> {
    // Shape must match exactly (no extras, no missing), then judge compares values
    if (!isPlainObject(expectedJson) || !isPlainObject(capturedJson)) {
      return {
        status: EvalRunCellStatusENUM.FAILED,
        judgeVerdict: null,
        diffSummary: null,
        errorCode: null,
      };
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
    );
    return {
      status: verdict.unavailable
        ? EvalRunCellStatusENUM.ERRORED
        : verdict.equivalent
          ? EvalRunCellStatusENUM.PASSED
          : EvalRunCellStatusENUM.FAILED,
      judgeVerdict: verdict,
      diffSummary: diff,
      errorCode: verdict.unavailable
        ? EvalErrorCodeENUM.JUDGE_UNAVAILABLE
        : null,
    };
  }

  /**
   * RUBRIC (H15) — grade the text output against a checklist of requirements.
   * There is no gold reference, so `expected` is null; the operator's evalPrompt
   * (the requirements) drives the judge. `DEFAULT_RUBRIC_PROMPT` is the default
   * framing if no evalPrompt is supplied (the invariant requires one for RUBRIC,
   * so this fallback is defensive).
   */
  private async rubric(
    capturedOutput: string | null,
    evalPrompt: string,
  ): Promise<EvaluatorResult> {
    const verdict = await this.judge.judge({
      expected: null,
      actual: capturedOutput,
      capturedToolName: 'eval',
      judgePromptOverride: evalPrompt || DEFAULT_RUBRIC_PROMPT,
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
  ): Promise<EvaluatorResult> {
    const verdict = await this.judge.judge({
      expected: expectedText,
      actual: capturedOutput,
      capturedToolName: 'eval',
      judgePromptOverride: evalPrompt ?? DEFAULT_TEXT_CLOSE_PROMPT,
    });
    return this.verdictResult(verdict);
  }

  private verdictResult(verdict: JudgeVerdict): EvaluatorResult {
    return {
      status: verdict.unavailable
        ? EvalRunCellStatusENUM.ERRORED
        : verdict.equivalent
          ? EvalRunCellStatusENUM.PASSED
          : EvalRunCellStatusENUM.FAILED,
      judgeVerdict: verdict,
      diffSummary: null,
      errorCode: verdict.unavailable
        ? EvalErrorCodeENUM.JUDGE_UNAVAILABLE
        : null,
    };
  }

  private async callJudge(
    expected: unknown,
    actual: unknown,
    evalPrompt: string,
  ): Promise<JudgeVerdict> {
    return this.judge.judge({
      expected,
      actual,
      capturedToolName: 'eval',
      judgePromptOverride: evalPrompt,
    });
  }
}
