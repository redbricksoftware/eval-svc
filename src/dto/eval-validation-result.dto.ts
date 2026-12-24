import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export enum EvalMatcherENUM {
  EQUALS = 'EQUALS',
  CONTAINS = 'CONTAINS',
  REGEX = 'REGEX',
  ONE_OF = 'ONE_OF',
  JSONPATH_EQUALS = 'JSONPATH_EQUALS',
  LLM_JUDGE = 'LLM_JUDGE',
}

export enum EvalPresenceENUM {
  REQUIRED = 'REQUIRED',
  OPTIONAL = 'OPTIONAL',
  FORBIDDEN = 'FORBIDDEN',
  ALLOW_NULL = 'ALLOW_NULL',
}

export class EvalFieldValidationResultDTO {
  @ApiProperty({ description: 'JSONPath into expectedArgs' })
  path!: string;

  @ApiProperty({ enum: EvalPresenceENUM })
  presence!: EvalPresenceENUM;

  @ApiProperty({ enum: EvalMatcherENUM })
  matcher!: EvalMatcherENUM;

  @ApiPropertyOptional()
  expected?: unknown;

  @ApiPropertyOptional({
    description: 'Actual value at path, or undefined if absent',
  })
  actual?: unknown;

  @ApiProperty()
  passed!: boolean;

  @ApiPropertyOptional({
    description:
      'Why the rule failed (or judge reasoning if matcher=LLM_JUDGE)',
  })
  reason?: string;

  @ApiPropertyOptional({
    description: 'Free-text judge reasoning when matcher=LLM_JUDGE',
  })
  judgeReasoning?: string;
}

export class EvalValidationResultDTO {
  @ApiProperty({
    description:
      'true when toolName matched + every field rule passed (after optional judge override)',
  })
  passed!: boolean;

  @ApiProperty({
    description:
      'Whether the captured tool name matched the expected (or expected ONE_OF list)',
  })
  toolNamePassed!: boolean;

  @ApiProperty({ type: [EvalFieldValidationResultDTO] })
  fields!: EvalFieldValidationResultDTO[];

  @ApiProperty({ description: 'true if any field judge OR payload judge ran' })
  judgeUsed!: boolean;

  @ApiPropertyOptional({
    description: 'Aggregated payload-judge reasoning, if invoked',
  })
  payloadJudgeReasoning?: string;

  @ApiPropertyOptional({
    description: 'Whether payload judge flipped a strict-fail to pass',
  })
  payloadJudgeOverridden?: boolean;

  @ApiPropertyOptional({
    description:
      'Whether payload judge vetoed a strict-pass (fields passed but judge said not equivalent)',
  })
  payloadJudgeVetoed?: boolean;
}
