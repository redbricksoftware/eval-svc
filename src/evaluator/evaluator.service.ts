import { Injectable } from '@nestjs/common';
import { EvalTypeENUM } from '@kineticflux/shared-dto/enums/eval-type.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-cell-status.enum';
import { JudgeService, JudgeVerdict } from '../judge/judge.service.js';
import { hasDangerousKey, jsonDeepEqual } from './json-deep-equal.js';
import { jsonShapeDiff, ShapeDiffResult } from './json-shape-diff.js';

export interface EvaluatorInput {
  evalType: EvalTypeENUM;
  expectedJson: unknown;
  evalPrompt: string | null;
  capturedJson: unknown;
  capturedOutput: string | null;
}

export interface EvaluatorResult {
  status: EvalRunCellStatusENUM.PASSED | EvalRunCellStatusENUM.FAILED;
  judgeVerdict: JudgeVerdict | null;
  diffSummary: ShapeDiffResult | null;
  errorCode: string | null;
}

// H14: reject prototype-pollution own-keys so JSON evaluators never recurse
// into a captured payload's __proto__/constructor/prototype chain.
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return (
    v !== null &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    !hasDangerousKey(Object.keys(v))
  );
}

@Injectable()
export class EvaluatorService {
  constructor(private readonly judge: JudgeService) {}

  async evaluate(input: EvaluatorInput): Promise<EvaluatorResult> {
    const { evalType, expectedJson, evalPrompt, capturedJson, capturedOutput } =
      input;

    switch (evalType) {
      case EvalTypeENUM.JSON_EXACT:
        return this.exact(expectedJson, capturedJson);

      case EvalTypeENUM.JSON_SCHEMA_ONLY:
        return this.schemaOnly(expectedJson, capturedJson);

      case EvalTypeENUM.JSON_REQUIRED_EXACT:
        return this.requiredExact(expectedJson, capturedJson);

      case EvalTypeENUM.JSON_REQUIRED_CLOSE:
        return this.requiredClose(expectedJson, capturedJson, evalPrompt!);

      case EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE:
        return this.exactShapeClose(expectedJson, capturedJson, evalPrompt!);

      case EvalTypeENUM.AGENT:
        return this.agent(capturedOutput, evalPrompt!);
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
      status: verdict.equivalent
        ? EvalRunCellStatusENUM.PASSED
        : EvalRunCellStatusENUM.FAILED,
      judgeVerdict: verdict,
      diffSummary: diff,
      errorCode: verdict.reasoning.startsWith('JUDGE_UNAVAILABLE')
        ? 'JUDGE_UNAVAILABLE'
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
      status: verdict.equivalent
        ? EvalRunCellStatusENUM.PASSED
        : EvalRunCellStatusENUM.FAILED,
      judgeVerdict: verdict,
      diffSummary: diff,
      errorCode: verdict.reasoning.startsWith('JUDGE_UNAVAILABLE')
        ? 'JUDGE_UNAVAILABLE'
        : null,
    };
  }

  private async agent(
    capturedOutput: string | null,
    evalPrompt: string,
  ): Promise<EvaluatorResult> {
    const verdict = await this.callJudge(
      evalPrompt,
      capturedOutput,
      evalPrompt,
    );
    return {
      status: verdict.equivalent
        ? EvalRunCellStatusENUM.PASSED
        : EvalRunCellStatusENUM.FAILED,
      judgeVerdict: verdict,
      diffSummary: null,
      errorCode: verdict.reasoning.startsWith('JUDGE_UNAVAILABLE')
        ? 'JUDGE_UNAVAILABLE'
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
