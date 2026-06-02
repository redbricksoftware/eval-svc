import { EvalTypeENUM } from '@kineticflux/shared-dto/enums/eval-type.enum';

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

function isPresent(v: unknown): boolean {
  return v !== null && v !== undefined;
}

export function validateTestCaseInvariants(input: Input): void {
  const { evalType, expectedJson, expectedText, evalPrompt, models } = input;

  // expectedJson: required for JSON_* types; must be null for the text types.
  const isTextType =
    evalType === EvalTypeENUM.RUBRIC || evalType === EvalTypeENUM.TEXT_CLOSE;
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

  if (!Array.isArray(models) || models.length < 1) {
    throw new InvariantError(
      'models',
      'models must contain at least one entry',
    );
  }
}
