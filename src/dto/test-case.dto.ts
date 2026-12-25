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
  EvalProviderENUM,
  EvalRunKindENUM,
  EvalTypeENUM,
  type CloneTestCaseDTO as SdkCloneTestCaseDTO,
  type CreateTestCaseDTO as SdkCreateTestCaseDTO,
  type RotateWebhookTokenResponseDTO as SdkRotateWebhookTokenResponseDTO,
  type TestCaseDTO as SdkTestCaseDTO,
  type TriggerWebhookDTO as SdkTriggerWebhookDTO,
  type TriggerWebhookResponseDTO as SdkTriggerWebhookResponseDTO,
  type UpdateTestCaseDTO as SdkUpdateTestCaseDTO,
} from '@redbricksoftware/eval-svc-sdk/types';
import {
  EvalAttachmentRefDTO,
  MAX_TEST_CASE_ATTACHMENTS,
} from './attachment.dto.js';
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

  @ApiPropertyOptional({ nullable: true, enum: EvalProviderENUM })
  judgeModelProvider!: EvalProviderENUM | null;

  @ApiPropertyOptional({ nullable: true })
  judgeModelId!: string | null;

  @ApiProperty()
  scheduleEnabled!: boolean;

  @ApiPropertyOptional({ nullable: true })
  scheduleCron!: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, format: 'date-time' })
  nextScheduledRunAt!: string | null;

  @ApiProperty()
  webhookEnabled!: boolean;

  @ApiProperty()
  hasWebhookToken!: boolean;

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

  @ApiProperty({ type: [EvalAttachmentRefDTO] })
  attachments!: EvalAttachmentRefDTO[];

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

  @ApiPropertyOptional({ nullable: true, enum: EvalProviderENUM })
  @IsOptional()
  @IsEnum(EvalProviderENUM)
  judgeModelProvider?: EvalProviderENUM | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  judgeModelId?: string | null;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  scheduleEnabled?: boolean;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  scheduleCron?: string | null;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  webhookEnabled?: boolean;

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

  @ApiPropertyOptional({ type: [EvalAttachmentRefDTO] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_TEST_CASE_ATTACHMENTS)
  @ValidateNested({ each: true })
  @Type(() => EvalAttachmentRefDTO)
  attachments?: EvalAttachmentRefDTO[];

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

  @ApiPropertyOptional({ nullable: true, enum: EvalProviderENUM })
  @IsOptional()
  @IsEnum(EvalProviderENUM)
  judgeModelProvider?: EvalProviderENUM | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  judgeModelId?: string | null;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  scheduleEnabled?: boolean;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  scheduleCron?: string | null;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  webhookEnabled?: boolean;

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

  @ApiPropertyOptional({ type: [EvalAttachmentRefDTO] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_TEST_CASE_ATTACHMENTS)
  @ValidateNested({ each: true })
  @Type(() => EvalAttachmentRefDTO)
  attachments?: EvalAttachmentRefDTO[];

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

export class RotateWebhookTokenResponseDTO implements SdkRotateWebhookTokenResponseDTO {
  @ApiProperty()
  token!: string;

  @ApiProperty()
  webhookPath!: string;
}

export class TriggerWebhookDTO implements SdkTriggerWebhookDTO {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  triggeredBy?: string;
}

export class TriggerWebhookResponseDTO implements SdkTriggerWebhookResponseDTO {
  @ApiProperty({ format: 'uuid' })
  runId!: string;

  @ApiProperty({ format: 'uuid' })
  testCaseId!: string;

  @ApiProperty({ enum: EvalRunKindENUM })
  kind!: EvalRunKindENUM;
}
