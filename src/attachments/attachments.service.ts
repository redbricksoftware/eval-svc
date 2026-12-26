import {
  BadRequestException,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { In, QueryFailedError, Repository } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import type { EvalAttachmentMimeType } from '@redbricksoftware/eval-svc-sdk/types';
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  EvalAttachmentMetadataDTO,
  MAX_ATTACHMENT_BYTES,
} from '../dto/attachment.dto.js';
import { EvalAttachmentEntity } from './entities/eval-attachment.entity.js';
import {
  extractImageDimensions,
  hasValidImageMagicBytes,
} from './image-metadata.js';

const ALLOWED_MIME_SET: ReadonlySet<string> = new Set(
  ALLOWED_ATTACHMENT_MIME_TYPES,
);

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

const METADATA_SELECT = {
  id: true,
  sha256: true,
  mimeType: true,
  byteSize: true,
  width: true,
  height: true,
  filename: true,
} as const;

export interface UploadAttachmentOpts {
  buffer: Buffer;
  mimeType: string;
  filename?: string | null;
}

export interface UploadAttachmentBase64Opts {
  mimeType: string;
  dataBase64: string;
  filename?: string | null;
}

@Injectable()
export class AttachmentsService {
  constructor(
    @InjectRepository(EvalAttachmentEntity)
    private readonly repo: Repository<EvalAttachmentEntity>,
  ) {}

  async upload(opts: UploadAttachmentOpts): Promise<EvalAttachmentMetadataDTO> {
    const mimeType = opts.mimeType.trim().toLowerCase();
    if (!ALLOWED_MIME_SET.has(mimeType)) {
      throw new BadRequestException(
        `unsupported mimeType '${opts.mimeType}'; allowed: ${ALLOWED_ATTACHMENT_MIME_TYPES.join(', ')}`,
      );
    }

    if (!opts.buffer || opts.buffer.length === 0) {
      throw new BadRequestException('attachment data must not be empty');
    }

    if (opts.buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new PayloadTooLargeException(
        `attachment exceeds maximum size of ${MAX_ATTACHMENT_BYTES} bytes`,
      );
    }

    if (!hasValidImageMagicBytes(opts.buffer, mimeType)) {
      throw new BadRequestException(
        `attachment contents do not match declared mimeType '${mimeType}'`,
      );
    }

    const sanitizedFilename = sanitizeFilename(opts.filename);
    const sha256 = createHash('sha256').update(opts.buffer).digest('hex');

    const existing = await this.repo.findOne({
      where: { sha256 },
      select: METADATA_SELECT,
    });
    if (existing) {
      return this.toMetadataDTO(existing);
    }

    const { width, height } = extractImageDimensions(opts.buffer, mimeType);
    const entity = this.repo.create({
      id: uuidv7(),
      sha256,
      mimeType,
      byteSize: opts.buffer.length,
      width,
      height,
      filename: sanitizedFilename,
      data: opts.buffer,
      createdAt: new Date(),
    });

    try {
      await this.repo.save(entity);
    } catch (err) {
      if (isUniqueViolation(err)) {
        const winner = await this.repo.findOne({
          where: { sha256 },
          select: METADATA_SELECT,
        });
        if (winner) return this.toMetadataDTO(winner);
      }
      throw err;
    }

    return this.toMetadataDTO(entity);
  }

  async uploadFromBase64(
    opts: UploadAttachmentBase64Opts,
  ): Promise<EvalAttachmentMetadataDTO> {
    const cleaned = opts.dataBase64.replace(/\s+/g, '');
    if (
      cleaned.length === 0 ||
      cleaned.length % 4 !== 0 ||
      !BASE64_PATTERN.test(cleaned)
    ) {
      throw new BadRequestException('dataBase64 is not valid base64');
    }

    const buffer = Buffer.from(cleaned, 'base64');
    return this.upload({
      buffer,
      mimeType: opts.mimeType,
      filename: opts.filename,
    });
  }

  async getById(id: string): Promise<EvalAttachmentEntity> {
    const entity = await this.repo.findOne({ where: { id } });
    if (!entity) {
      throw new NotFoundException(`attachment ${id} not found`);
    }
    return entity;
  }

  async findByIds(ids: string[]): Promise<EvalAttachmentEntity[]> {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return [];
    return this.repo.find({ where: { id: In(uniqueIds) } });
  }

  private toMetadataDTO(
    entity: Pick<
      EvalAttachmentEntity,
      | 'id'
      | 'sha256'
      | 'mimeType'
      | 'byteSize'
      | 'width'
      | 'height'
      | 'filename'
    >,
  ): EvalAttachmentMetadataDTO {
    const dto = new EvalAttachmentMetadataDTO();
    dto.id = entity.id;
    dto.sha256 = entity.sha256;
    dto.mimeType = entity.mimeType as EvalAttachmentMimeType;
    dto.byteSize = entity.byteSize;
    dto.width = entity.width ?? null;
    dto.height = entity.height ?? null;
    dto.filename = entity.filename ?? null;
    return dto;
  }
}

function sanitizeFilename(filename?: string | null): string | null {
  if (typeof filename !== 'string') return null;
  const base = filename.split(/[/\\]/).pop() ?? '';
  let cleaned = '';
  for (let i = 0; i < base.length; i += 1) {
    const code = base.charCodeAt(i);
    const ch = base.charAt(i);
    if (code <= 0x1f || code === 0x7f || '":*?<>|'.includes(ch)) {
      continue;
    }
    cleaned += ch;
  }
  const trimmed = cleaned.replace(/^[.\s]+/, '').trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 255);
}

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof QueryFailedError &&
    (err as QueryFailedError & { driverError?: { code?: string } }).driverError
      ?.code === '23505'
  );
}
