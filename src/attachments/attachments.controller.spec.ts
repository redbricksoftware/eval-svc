import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Response } from 'express';
import { AttachmentsController } from './attachments.controller.js';
import type { AttachmentsService } from './attachments.service.js';

describe('AttachmentsController', () => {
  let service: {
    upload: jest.Mock;
    uploadFromBase64: jest.Mock;
    getById: jest.Mock;
  };
  let controller: AttachmentsController;

  beforeEach(() => {
    service = {
      upload: jest.fn(),
      uploadFromBase64: jest.fn(),
      getById: jest.fn(),
    };
    controller = new AttachmentsController(
      service as unknown as AttachmentsService,
    );
  });

  it('routes multipart file uploads to service.upload', async () => {
    const metadata = {
      id: 'att-1',
      sha256: 'a'.repeat(64),
      mimeType: 'image/png',
      byteSize: 4,
      width: null,
      height: null,
      filename: 'cell.png',
    };
    service.upload.mockResolvedValue(metadata);

    const file = {
      buffer: Buffer.from([1, 2, 3, 4]),
      mimetype: 'image/png',
      originalname: 'cell.png',
    };

    await expect(controller.upload(file, {})).resolves.toEqual(metadata);
    expect(service.upload).toHaveBeenCalledWith({
      buffer: file.buffer,
      mimeType: 'image/png',
      filename: 'cell.png',
    });
  });

  it('routes JSON base64 uploads to service.uploadFromBase64', async () => {
    const metadata = {
      id: 'att-2',
      sha256: 'b'.repeat(64),
      mimeType: 'image/jpeg',
      byteSize: 4,
      width: null,
      height: null,
      filename: 'slide.jpg',
    };
    service.uploadFromBase64.mockResolvedValue(metadata);

    await expect(
      controller.upload(undefined, {
        mimeType: 'image/jpeg',
        dataBase64: 'AQIDBA==',
        filename: 'slide.jpg',
      }),
    ).resolves.toEqual(metadata);
    expect(service.uploadFromBase64).toHaveBeenCalledWith({
      mimeType: 'image/jpeg',
      dataBase64: 'AQIDBA==',
      filename: 'slide.jpg',
    });
  });

  it('throws 400 when neither file nor JSON base64 payload is provided', () => {
    expect(() => controller.upload(undefined, {})).toThrow(BadRequestException);
  });

  it('streams raw bytes with immutable cache headers and Content-Type on GET', async () => {
    const data = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    service.getById.mockResolvedValue({
      id: 'att-1',
      mimeType: 'image/png',
      byteSize: data.length,
      data,
    });
    const res = {
      setHeader: jest.fn(),
      send: jest.fn(),
    };

    await controller.getById('att-1', res as unknown as Response);

    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'image/png');
    expect(res.setHeader).toHaveBeenCalledWith('Content-Length', '4');
    expect(res.setHeader).toHaveBeenCalledWith(
      'Cache-Control',
      'private, max-age=31536000, immutable',
    );
    expect(res.setHeader).toHaveBeenCalledWith(
      'X-Content-Type-Options',
      'nosniff',
    );
    expect(res.send).toHaveBeenCalledWith(data);
  });

  it('propagates 404 when attachment is missing', async () => {
    service.getById.mockRejectedValue(new NotFoundException('not found'));
    const res = { setHeader: jest.fn(), send: jest.fn() };
    await expect(
      controller.getById('missing', res as unknown as Response),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
