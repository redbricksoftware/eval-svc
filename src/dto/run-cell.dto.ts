import { ApiProperty } from '@nestjs/swagger';
import {
  EvalProviderENUM,
  EvalRunCellStatusENUM,
  type RunCellDTO as SdkRunCellDTO,
  type RunCellSummaryDTO as SdkRunCellSummaryDTO,
} from '@redbricksoftware/eval-svc-sdk/types';

export class RunCellDTO implements SdkRunCellDTO {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  runId!: string;

  @ApiProperty({ enum: EvalProviderENUM })
  provider!: EvalProviderENUM;

  @ApiProperty()
  modelId!: string;

  @ApiProperty({ enum: EvalRunCellStatusENUM })
  status!: EvalRunCellStatusENUM;

  @ApiProperty({ nullable: true })
  capturedOutput!: string | null;

  @ApiProperty({ nullable: true, type: 'object', additionalProperties: true })
  capturedJson!: unknown;

  @ApiProperty({
    nullable: true,
    type: 'object',
    additionalProperties: true,
    description: '{equivalent: bool, reasoning: string}',
  })
  judgeVerdict!: unknown;

  @ApiProperty({
    nullable: true,
    type: 'object',
    additionalProperties: true,
    description: '{missingKeys, extraKeys, diffPaths}',
  })
  diffSummary!: unknown;

  @ApiProperty()
  tokensIn!: number;

  @ApiProperty()
  tokensOut!: number;

  @ApiProperty()
  latencyMs!: number;

  @ApiProperty({ nullable: true })
  costUsd!: number | null;

  @ApiProperty({ nullable: true })
  errorCode!: string | null;

  @ApiProperty({ nullable: true })
  errorMessage!: string | null;

  @ApiProperty()
  attempt!: number;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  completedAt!: string | null;
}

export class RunCellSummaryDTO implements SdkRunCellSummaryDTO {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  runId!: string;

  @ApiProperty({ enum: EvalProviderENUM })
  provider!: EvalProviderENUM;

  @ApiProperty()
  modelId!: string;

  @ApiProperty({ enum: EvalRunCellStatusENUM })
  status!: EvalRunCellStatusENUM;

  @ApiProperty()
  tokensIn!: number;

  @ApiProperty()
  tokensOut!: number;

  @ApiProperty()
  latencyMs!: number;

  @ApiProperty({ nullable: true })
  costUsd!: number | null;

  @ApiProperty({ nullable: true })
  errorCode!: string | null;

  @ApiProperty({ nullable: true })
  errorMessage!: string | null;

  @ApiProperty()
  attempt!: number;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  completedAt!: string | null;
}
