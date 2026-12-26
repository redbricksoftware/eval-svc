import {
  BadRequestException,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { QueryFailedError, type Repository } from 'typeorm';
import { MAX_ATTACHMENT_BYTES } from '../dto/attachment.dto.js';
import { AttachmentsService } from './attachments.service.js';
import type { EvalAttachmentEntity } from './entities/eval-attachment.entity.js';

function makePngBuffer(width = 16, height = 12): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

describe('AttachmentsService', () => {
  let repo: {
    findOne: jest.Mock;
    find: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
  };
  let service: AttachmentsService;

  beforeEach(() => {
    repo = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn((v: unknown) => v),
      save: jest.fn().mockImplementation((v: unknown) => Promise.resolve(v)),
    };
    service = new AttachmentsService(
      repo as unknown as Repository<EvalAttachmentEntity>,
    );
  });

  it('stores a new image and returns lightweight metadata without data bytes', async () => {
    const buffer = makePngBuffer(32, 24);
    const expectedSha = createHash('sha256').update(buffer).digest('hex');
    repo.findOne.mockResolvedValue(null);

    const result = await service.upload({
      buffer,
      mimeType: 'image/png',
      filename: '  specimen.png  ',
    });

    expect(result.sha256).toBe(expectedSha);
    expect(result.mimeType).toBe('image/png');
    expect(result.byteSize).toBe(buffer.length);
    expect(result.width).toBe(32);
    expect(result.height).toBe(24);
    expect(result.filename).toBe('specimen.png');
    expect('data' in result).toBe(false);
    expect(repo.save).toHaveBeenCalledTimes(1);
  });

  it('deduplicates by sha256 without inserting a second row', async () => {
    const buffer = makePngBuffer();
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    repo.findOne.mockResolvedValue({
      id: '01900000-0000-7000-8000-000000000001',
      sha256,
      mimeType: 'image/png',
      byteSize: buffer.length,
      width: 16,
      height: 12,
      filename: 'first.png',
    });

    const result = await service.upload({
      buffer,
      mimeType: 'image/png',
      filename: 'duplicate.png',
    });

    expect(result.id).toBe('01900000-0000-7000-8000-000000000001');
    expect(result.filename).toBe('first.png');
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('recovers from concurrent unique-violation (23505) race by re-fetching winner', async () => {
    const buffer = makePngBuffer();
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    const winner = {
      id: '01900000-0000-7000-8000-000000000002',
      sha256,
      mimeType: 'image/png',
      byteSize: buffer.length,
      width: 16,
      height: 12,
      filename: 'winner.png',
    };
    repo.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
    repo.save.mockRejectedValueOnce(
      new QueryFailedError(
        'INSERT INTO eval_attachments ...',
        [],
        Object.assign(new Error('duplicate'), { code: '23505' }),
      ),
    );

    const result = await service.upload({
      buffer,
      mimeType: 'image/png',
      filename: 'racer.png',
    });

    expect(result.id).toBe(winner.id);
    expect(repo.findOne).toHaveBeenCalledTimes(2);
  });

  it('rejects disallowed MIME types, empty buffers, oversized payloads, and invalid base64', async () => {
    await expect(
      service.upload({
        buffer: Buffer.from([1, 2, 3]),
        mimeType: 'image/gif',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.upload({
        buffer: Buffer.alloc(0),
        mimeType: 'image/png',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.upload({
        buffer: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1),
        mimeType: 'image/png',
      }),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);

    await expect(
      service.uploadFromBase64({
        mimeType: 'image/png',
        dataBase64: '!!!not-base64!!!',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      service.uploadFromBase64({
        mimeType: 'image/png',
        dataBase64: '   ',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('decodes valid base64 and delegates to upload', async () => {
    const buffer = makePngBuffer(8, 8);
    repo.findOne.mockResolvedValue(null);

    const result = await service.uploadFromBase64({
      mimeType: 'image/png',
      dataBase64: buffer.toString('base64'),
      filename: 'b64.png',
    });

    expect(result.width).toBe(8);
    expect(result.height).toBe(8);
    expect(result.byteSize).toBe(buffer.length);
  });

  it('getById returns the row or throws NotFoundException when missing', async () => {
    const row = { id: 'att-1', mimeType: 'image/png', data: makePngBuffer() };
    repo.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(null);

    await expect(service.getById('att-1')).resolves.toBe(row);
    await expect(service.getById('missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('sanitizes filenames by stripping traversal, control chars, forbidden chars, leading dots, and capping length', async () => {
    const buffer = makePngBuffer(4, 4);
    repo.findOne.mockResolvedValue(null);

    const traversal = await service.upload({
      buffer,
      mimeType: 'image/png',
      filename: '..\\..\\etc/.hidden\u0000:bad*?<>|file.png',
    });
    expect(traversal.filename).toBe('hiddenbadfile.png');

    repo.findOne.mockResolvedValue(null);
    const emptyAfterSanitize = await service.upload({
      buffer,
      mimeType: 'image/png',
      filename: '...///\u0007:*?<>|',
    });
    expect(emptyAfterSanitize.filename).toBeNull();

    repo.findOne.mockResolvedValue(null);
    const oversized = await service.upload({
      buffer,
      mimeType: 'image/png',
      filename: `${'a'.repeat(300)}.png`,
    });
    expect(oversized.filename).toHaveLength(255);
  });

  it('rejects spoofed content whose magic bytes do not match declared MIME type and accepts valid JPEG/WebP', async () => {
    const spoofed = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    );
    for (const mimeType of ['image/png', 'image/jpeg', 'image/webp']) {
      await expect(
        service.upload({ buffer: spoofed, mimeType, filename: 'fake.img' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    }

    const validJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
    ]);
    repo.findOne.mockResolvedValue(null);
    await expect(
      service.upload({
        buffer: validJpeg,
        mimeType: 'image/jpeg',
        filename: 'ok.jpg',
      }),
    ).resolves.toMatchObject({ mimeType: 'image/jpeg', filename: 'ok.jpg' });

    const validWebp = Buffer.alloc(16);
    validWebp.write('RIFF', 0, 'ascii');
    validWebp.write('WEBP', 8, 'ascii');
    repo.findOne.mockResolvedValue(null);
    await expect(
      service.upload({
        buffer: validWebp,
        mimeType: 'image/webp',
        filename: 'ok.webp',
      }),
    ).resolves.toMatchObject({ mimeType: 'image/webp', filename: 'ok.webp' });
  });
});
