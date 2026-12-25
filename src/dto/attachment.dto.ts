import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import type {
  EvalAttachmentMetadataDTO as SdkEvalAttachmentMetadataDTO,
  EvalAttachmentMimeType,
  EvalAttachmentRefDTO as SdkEvalAttachmentRefDTO,
} from '@redbricksoftware/eval-svc-sdk/types';

export const ALLOWED_ATTACHMENT_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_TEST_CASE_ATTACHMENTS = 5;

export class EvalAttachmentRefDTO implements SdkEvalAttachmentRefDTO {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  id!: string;

  @ApiProperty({ description: 'SHA-256 hex digest of the image bytes' })
  @IsString()
  @Matches(/^[0-9a-f]{64}$/i, {
    message: 'sha256 must be a 64-character hex digest',
  })
  sha256!: string;

  @ApiProperty({ enum: ALLOWED_ATTACHMENT_MIME_TYPES })
  @IsIn(ALLOWED_ATTACHMENT_MIME_TYPES)
  mimeType!: EvalAttachmentMimeType;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  filename?: string;
}

export class EvalAttachmentMetadataDTO implements SdkEvalAttachmentMetadataDTO {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  sha256!: string;

  @ApiProperty({ enum: ALLOWED_ATTACHMENT_MIME_TYPES })
  mimeType!: EvalAttachmentMimeType;

  @ApiProperty()
  byteSize!: number;

  @ApiPropertyOptional({ nullable: true })
  width!: number | null;

  @ApiPropertyOptional({ nullable: true })
  height!: number | null;

  @ApiPropertyOptional({ nullable: true })
  filename!: string | null;
}

export class UploadAttachmentJsonDTO {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  filename?: string;

  @ApiPropertyOptional({ enum: ALLOWED_ATTACHMENT_MIME_TYPES })
  @IsOptional()
  @IsString()
  mimeType?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  dataBase64?: string;
}
