import {
  EvalOutputEnforcementENUM,
  EvalOutputFormatENUM,
  EvalProviderENUM,
  EvalTypeENUM,
} from '@redbricksoftware/eval-svc-sdk/types';
// The canonical plain-object test the evaluator grades with (N6). Sharing it is
// the point of evaluatorser-1-2: what the grader cannot compare, the writer must
// not accept. It is a pure predicate — no NestJS, no DB.
import { isPlainObject } from '../evaluator/json-deep-equal.js';
import { validateCronExpression } from '../triggers/cron-schedule.js';

export class InvariantError extends Error {
  constructor(
    public readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'InvariantError';
  }
}

type Input = {
  evalType: EvalTypeENUM;
  outputFormat?: EvalOutputFormatENUM | null;
  outputSchema?: unknown;
  outputSample?: string | null;
  outputEnforcement?: EvalOutputEnforcementENUM;
  judgeModelProvider?: EvalProviderENUM | null;
  judgeModelId?: string | null;
  scheduleEnabled?: boolean;
  scheduleCron?: string | null;
  expectedJson: unknown;
  expectedText: string | null | undefined;
  evalPrompt: string | null | undefined;
  models: Array<{ provider: string; modelId: string }>;
};

// Types whose grading invokes the LLM judge AND require a non-empty evalPrompt
// to drive that judge. (TEXT_CLOSE also uses the judge but supplies its own
// default prompt, so evalPrompt is optional there — it is NOT in this set.)
const REQUIRES_JUDGE = new Set<EvalTypeENUM>([
  EvalTypeENUM.JSON_REQUIRED_CLOSE,
  EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE,
  EvalTypeENUM.RUBRIC,
]);

// evaluatorser-1-2: types the evaluator grades by KEY SET (jsonShapeDiff), which
// is only defined for a JSON object. A top-level array or scalar expectedJson
// was accepted at write time and then hard-FAILED every cell of the case
// forever. JSON_EXACT is deliberately absent — it compares by deep equality,
// which is perfectly well-defined for arrays and scalars.
const REQUIRES_OBJECT_EXPECTED_JSON = new Set<EvalTypeENUM>([
  EvalTypeENUM.JSON_SCHEMA_ONLY,
  EvalTypeENUM.JSON_REQUIRED_EXACT,
  EvalTypeENUM.JSON_REQUIRED_CLOSE,
  EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE,
]);

function isPresent(v: unknown): boolean {
  return v !== null && v !== undefined;
}

export function validateTestCaseInvariants(input: Input): void {
  const {
    evalType,
    outputFormat,
    outputSchema,
    outputEnforcement,
    judgeModelProvider,
    judgeModelId,
    scheduleEnabled,
    scheduleCron,
    expectedJson,
    expectedText,
    evalPrompt,
    models,
  } = input;

  // expectedJson: required for JSON_* types; must be null for the text types.
  const isTextType =
    evalType === EvalTypeENUM.RUBRIC || evalType === EvalTypeENUM.TEXT_CLOSE;

  const effectiveFormat =
    outputFormat ??
    (isTextType ? EvalOutputFormatENUM.TEXT : EvalOutputFormatENUM.JSON);

  if (
    !isTextType &&
    outputFormat !== undefined &&
    outputFormat !== null &&
    outputFormat !== EvalOutputFormatENUM.JSON
  ) {
    throw new InvariantError(
      'outputFormat',
      'outputFormat must be JSON for JSON eval types',
    );
  }

  if (isPresent(outputSchema) && !isPlainObject(outputSchema)) {
    throw new InvariantError(
      'outputSchema',
      'outputSchema must be a JSON object',
    );
  }

  if (outputEnforcement === EvalOutputEnforcementENUM.NATIVE) {
    if (effectiveFormat !== EvalOutputFormatENUM.JSON) {
      throw new InvariantError(
        'outputEnforcement',
        'NATIVE enforcement is only supported when outputFormat is JSON',
      );
    }
    if (!isPresent(outputSchema)) {
      throw new InvariantError(
        'outputSchema',
        'outputSchema is required when outputEnforcement is NATIVE',
      );
    }
  }

  const hasJudgeProvider = isPresent(judgeModelProvider);
  const hasJudgeModel = isPresent(judgeModelId) && judgeModelId!.trim() !== '';
  if (hasJudgeProvider && !hasJudgeModel) {
    throw new InvariantError(
      'judgeModelId',
      'judgeModelId is required when judgeModelProvider is set',
    );
  }
  if (!hasJudgeProvider && hasJudgeModel) {
    throw new InvariantError(
      'judgeModelProvider',
      'judgeModelProvider is required when judgeModelId is set',
    );
  }
  if (
    !hasJudgeProvider &&
    isPresent(judgeModelId) &&
    judgeModelId!.trim() === ''
  ) {
    throw new InvariantError('judgeModelId', 'judgeModelId must not be blank');
  }

  const trimmedCron =
    typeof scheduleCron === 'string' ? scheduleCron.trim() : '';
  if (scheduleEnabled === true) {
    if (!trimmedCron) {
      throw new InvariantError(
        'scheduleCron',
        'scheduleCron is required when scheduleEnabled is true',
      );
    }
    const cronCheck = validateCronExpression(trimmedCron);
    if (!cronCheck.valid) {
      throw new InvariantError('scheduleCron', cronCheck.reason);
    }
  } else if (trimmedCron) {
    const cronCheck = validateCronExpression(trimmedCron);
    if (!cronCheck.valid) {
      throw new InvariantError('scheduleCron', cronCheck.reason);
    }
  }
  if (isTextType) {
    if (isPresent(expectedJson)) {
      throw new InvariantError(
        'expectedJson',
        `expectedJson must be null when evalType is ${evalType}`,
      );
    }
  } else {
    if (!isPresent(expectedJson)) {
      throw new InvariantError(
        'expectedJson',
        `expectedJson is required when evalType is ${evalType}`,
      );
    }
    // evaluatorser-1-2 (write-time half; the evaluator also stamps
    // EXPECTED_NOT_OBJECT at grade time for rows that predate this check).
    if (
      REQUIRES_OBJECT_EXPECTED_JSON.has(evalType) &&
      !isPlainObject(expectedJson)
    ) {
      throw new InvariantError(
        'expectedJson',
        `expectedJson must be a JSON object when evalType is ${evalType}`,
      );
    }
  }

  // expectedText: required for TEXT_CLOSE; must be null for every other type.
  if (evalType === EvalTypeENUM.TEXT_CLOSE) {
    if (!isPresent(expectedText) || expectedText!.trim() === '') {
      throw new InvariantError(
        'expectedText',
        'expectedText is required when evalType is TEXT_CLOSE',
      );
    }
  } else if (isPresent(expectedText)) {
    throw new InvariantError(
      'expectedText',
      `expectedText must be null when evalType is ${evalType}`,
    );
  }

  // evalPrompt: required for the judge-driven types that don't supply a default.
  if (
    REQUIRES_JUDGE.has(evalType) &&
    (evalPrompt === null ||
      evalPrompt === undefined ||
      evalPrompt.trim() === '')
  ) {
    throw new InvariantError(
      'evalPrompt',
      `evalPrompt is required when evalType is ${evalType}`,
    );
  }

  // evaluatorser-1-1: TEXT_CLOSE's evalPrompt is optional (the judge supplies
  // DEFAULT_TEXT_CLOSE_PROMPT when it is absent), but a PRESENT blank string is
  // not "absent" to a `??` — it used to reach the judge as the entire prompt
  // template, leaving it with no closeness criteria. Absent or meaningful; never
  // blank.
  if (
    evalType === EvalTypeENUM.TEXT_CLOSE &&
    isPresent(evalPrompt) &&
    evalPrompt!.trim() === ''
  ) {
    throw new InvariantError(
      'evalPrompt',
      'evalPrompt must not be blank when evalType is TEXT_CLOSE (omit it to use the default prompt)',
    );
  }

  if (!Array.isArray(models) || models.length < 1) {
    throw new InvariantError(
      'models',
      'models must contain at least one entry',
    );
  }

  const seenModels = new Set<string>();
  for (const m of models) {
    const key = `${m.provider}:${m.modelId}`;
    if (seenModels.has(key)) {
      throw new InvariantError(
        'models',
        `duplicate model entry: ${m.provider}/${m.modelId}`,
      );
    }
    seenModels.add(key);
  }
}
