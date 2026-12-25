import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
  EvalAttachmentMetadataDTO,
  MAX_ATTACHMENT_BYTES,
  UploadAttachmentJsonDTO,
} from '../dto/attachment.dto.js';
import { AttachmentsService } from './attachments.service.js';

interface UploadedFileLike {
  buffer: Buffer;
  mimetype: string;
  originalname?: string;
}

@ApiTags('attachments')
@Controller('attachments')
export class AttachmentsController {
  constructor(private readonly service: AttachmentsService) {}

  @Post()
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: MAX_ATTACHMENT_BYTES } }),
  )
  @ApiOperation({
    summary:
      'Upload an image attachment (multipart `file` or JSON `{ filename?, mimeType, dataBase64 }`), deduplicated by sha256',
  })
  @ApiOkResponse({ type: EvalAttachmentMetadataDTO })
  upload(
    @UploadedFile() file: UploadedFileLike | undefined,
    @Body() body: UploadAttachmentJsonDTO | undefined,
  ): Promise<EvalAttachmentMetadataDTO> {
    if (file) {
      return this.service.upload({
        buffer: file.buffer,
        mimeType: file.mimetype,
        filename: body?.filename || file.originalname,
      });
    }
    if (body?.mimeType && body?.dataBase64) {
      return this.service.uploadFromBase64({
        mimeType: body.mimeType,
        dataBase64: body.dataBase64,
        filename: body.filename,
      });
    }
    throw new BadRequestException(
      'provide either a multipart file upload or JSON { mimeType, dataBase64 }',
    );
  }

  @Get(':id')
  @ApiOperation({ summary: 'Download raw attachment bytes by id' })
  async getById(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Res() res: Response,
  ): Promise<void> {
    const attachment = await this.service.getById(id);
    res.setHeader('Content-Type', attachment.mimeType);
    res.setHeader('Content-Length', String(attachment.byteSize));
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(attachment.data);
  }
}
