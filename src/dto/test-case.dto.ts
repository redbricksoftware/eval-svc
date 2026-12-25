import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import {
  EvalOutputEnforcementENUM,
  EvalOutputFormatENUM,
  EvalTypeENUM,
  type CloneTestCaseDTO as SdkCloneTestCaseDTO,
  type CreateTestCaseDTO as SdkCreateTestCaseDTO,
  type TestCaseDTO as SdkTestCaseDTO,
  type UpdateTestCaseDTO as SdkUpdateTestCaseDTO,
} from '@redbricksoftware/eval-svc-sdk/types';
import { ModelSelectionDTO } from './model-selection.dto.js';

export class TestCaseDTO implements SdkTestCaseDTO {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiPropertyOptional({ nullable: true })
  description!: string | null;

  @ApiProperty()
  systemPrompt!: string;

  @ApiProperty()
  userPrompt!: string;

  @ApiProperty()
  inputData!: string;

  @ApiProperty({ enum: EvalTypeENUM })
  evalType!: EvalTypeENUM;

  @ApiPropertyOptional({ nullable: true, enum: EvalOutputFormatENUM })
  outputFormat!: EvalOutputFormatENUM | null;

  @ApiPropertyOptional({
    nullable: true,
    type: 'object',
    additionalProperties: true,
  })
  outputSchema!: Record<string, unknown> | null;

  @ApiPropertyOptional({ nullable: true })
  outputSample!: string | null;

  @ApiProperty({ enum: EvalOutputEnforcementENUM })
  outputEnforcement!: EvalOutputEnforcementENUM;

  @ApiPropertyOptional({
    nullable: true,
    type: 'object',
    additionalProperties: true,
  })
  expectedJson!: unknown;

  @ApiPropertyOptional({ nullable: true })
  expectedText!: string | null;

  @ApiPropertyOptional({ nullable: true })
  evalPrompt!: string | null;

  @ApiProperty({ type: [ModelSelectionDTO] })
  models!: ModelSelectionDTO[];

  @ApiPropertyOptional({
    nullable: true,
    type: 'object',
    additionalProperties: true,
  })
  fieldOverrides!: unknown;

  @ApiProperty({ type: [String] })
  tags!: string[];

  @ApiProperty()
  enabled!: boolean;

  @ApiPropertyOptional({ nullable: true })
  createdBy!: string | null;

  @ApiPropertyOptional({ nullable: true })
  updatedBy!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: string;
}

export class CreateTestCaseDTO implements SdkCreateTestCaseDTO {
  @ApiProperty()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @ApiProperty()
  @IsString()
  @MaxLength(20000)
  systemPrompt!: string;

  @ApiProperty()
  @IsString()
  @MaxLength(20000)
  userPrompt!: string;

  @ApiProperty()
  @IsString()
  @MaxLength(50000)
  inputData!: string;

  @ApiProperty({ enum: EvalTypeENUM })
  @IsEnum(EvalTypeENUM)
  evalType!: EvalTypeENUM;

  @ApiPropertyOptional({ nullable: true, enum: EvalOutputFormatENUM })
  @IsOptional()
  @IsEnum(EvalOutputFormatENUM)
  outputFormat?: EvalOutputFormatENUM | null;

  @ApiPropertyOptional({
    nullable: true,
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  outputSchema?: Record<string, unknown> | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(50000)
  outputSample?: string | null;

  @ApiPropertyOptional({
    enum: EvalOutputEnforcementENUM,
    default: EvalOutputEnforcementENUM.NONE,
  })
  @IsOptional()
  @IsEnum(EvalOutputEnforcementENUM)
  outputEnforcement?: EvalOutputEnforcementENUM;

  @ApiPropertyOptional({
    nullable: true,
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  expectedJson?: unknown;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(50000)
  expectedText?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(20000)
  evalPrompt?: string;

  @ApiProperty({ type: [ModelSelectionDTO] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ModelSelectionDTO)
  models!: ModelSelectionDTO[];

  @ApiPropertyOptional({
    nullable: true,
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  fieldOverrides?: unknown;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  tags?: string[];

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class UpdateTestCaseDTO implements SdkUpdateTestCaseDTO {
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(20000)
  systemPrompt?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(20000)
  userPrompt?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(50000)
  inputData?: string;

  @ApiPropertyOptional({ enum: EvalTypeENUM })
  @IsOptional()
  @IsEnum(EvalTypeENUM)
  evalType?: EvalTypeENUM;

  @ApiPropertyOptional({ nullable: true, enum: EvalOutputFormatENUM })
  @IsOptional()
  @IsEnum(EvalOutputFormatENUM)
  outputFormat?: EvalOutputFormatENUM | null;

  @ApiPropertyOptional({
    nullable: true,
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  @IsObject()
  outputSchema?: Record<string, unknown> | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(50000)
  outputSample?: string | null;

  @ApiPropertyOptional({ enum: EvalOutputEnforcementENUM })
  @IsOptional()
  @IsEnum(EvalOutputEnforcementENUM)
  outputEnforcement?: EvalOutputEnforcementENUM;

  @ApiPropertyOptional({
    nullable: true,
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  expectedJson?: unknown;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(50000)
  expectedText?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(20000)
  evalPrompt?: string;

  @ApiPropertyOptional({ type: [ModelSelectionDTO] })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ModelSelectionDTO)
  models?: ModelSelectionDTO[];

  @ApiPropertyOptional({
    nullable: true,
    type: 'object',
    additionalProperties: true,
  })
  @IsOptional()
  fieldOverrides?: unknown;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  tags?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class CloneTestCaseDTO implements SdkCloneTestCaseDTO {
  @ApiProperty()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name!: string;
}
