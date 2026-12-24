import { ApiProperty } from '@nestjs/swagger';
import {
  EvalRunKindENUM,
  EvalRunStatusENUM,
  type RunDTO as SdkRunDTO,
} from '@redbricksoftware/eval-svc-sdk/types';

export class RunDTO implements SdkRunDTO {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  testCaseId!: string;

  @ApiProperty({ type: 'object', additionalProperties: true })
  testCaseSnapshot!: unknown;

  @ApiProperty({ enum: EvalRunKindENUM })
  kind!: EvalRunKindENUM;

  @ApiProperty({ nullable: true })
  triggeredByUserId!: string | null;

  @ApiProperty({ enum: EvalRunStatusENUM })
  status!: EvalRunStatusENUM;

  @ApiProperty()
  totalCells!: number;

  @ApiProperty()
  completedCells!: number;

  @ApiProperty()
  passedCells!: number;

  @ApiProperty()
  failedCells!: number;

  @ApiProperty()
  erroredCells!: number;

  @ApiProperty()
  totalCostUsd!: number;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  startedAt!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  completedAt!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
}
