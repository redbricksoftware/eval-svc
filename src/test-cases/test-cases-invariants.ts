import { EvalTypeENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-type.enum';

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
  evalPrompt: string | null | undefined;
  models: Array<{ provider: string; modelId: string }>;
};

const REQUIRES_JUDGE = new Set<EvalTypeENUM>([
  EvalTypeENUM.JSON_REQUIRED_CLOSE,
  EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE,
  EvalTypeENUM.AGENT,
]);

export function validateTestCaseInvariants(input: Input): void {
  const { evalType, expectedJson, evalPrompt, models } = input;

  if (evalType === EvalTypeENUM.AGENT) {
    if (expectedJson !== null && expectedJson !== undefined) {
      throw new InvariantError(
        'expectedJson',
        'expectedJson must be null when evalType is AGENT',
      );
    }
  } else {
    if (expectedJson === null || expectedJson === undefined) {
      throw new InvariantError(
        'expectedJson',
        `expectedJson is required when evalType is ${evalType}`,
      );
    }
  }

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
