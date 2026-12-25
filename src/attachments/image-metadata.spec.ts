import { extractImageDimensions } from './image-metadata.js';

describe('extractImageDimensions', () => {
  it('parses PNG IHDR dimensions', () => {
    const buf = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
    buf.writeUInt32BE(13, 8);
    buf.write('IHDR', 12, 'ascii');
    buf.writeUInt32BE(640, 16);
    buf.writeUInt32BE(480, 20);
    expect(extractImageDimensions(buf, 'image/png')).toEqual({
      width: 640,
      height: 480,
    });
  });

  it('parses JPEG SOF0 dimensions', () => {
    const buf = Buffer.from([
      0xff,
      0xd8, // SOI
      0xff,
      0xe0,
      0x00,
      0x04,
      0x00,
      0x00, // APP0 segment (length 4)
      0xff,
      0xc0,
      0x00,
      0x0b,
      0x08, // SOF0, length 11, precision 8
      0x01,
      0x2c, // height = 300
      0x01,
      0x90, // width = 400
      0x03,
      0x00,
      0x00,
      0x00,
    ]);
    expect(extractImageDimensions(buf, 'image/jpeg')).toEqual({
      width: 400,
      height: 300,
    });
  });

  it('parses WebP VP8L dimensions', () => {
    const buf = Buffer.alloc(25);
    buf.write('RIFF', 0, 'ascii');
    buf.write('WEBP', 8, 'ascii');
    buf.write('VP8L', 12, 'ascii');
    buf[20] = 0x2f;
    // width = 128 (127), height = 64 (63)
    const packed = 127 | (63 << 14);
    buf.writeUInt32LE(packed, 21);
    expect(extractImageDimensions(buf, 'image/webp')).toEqual({
      width: 128,
      height: 64,
    });
  });

  it('parses WebP VP8X dimensions', () => {
    const buf = Buffer.alloc(30);
    buf.write('RIFF', 0, 'ascii');
    buf.write('WEBP', 8, 'ascii');
    buf.write('VP8X', 12, 'ascii');
    buf.writeUIntLE(799, 24, 3);
    buf.writeUIntLE(599, 27, 3);
    expect(extractImageDimensions(buf, 'image/webp')).toEqual({
      width: 800,
      height: 600,
    });
  });

  it('returns null dimensions for short or unrecognized buffers', () => {
    expect(extractImageDimensions(Buffer.from([1, 2, 3]), 'image/png')).toEqual(
      { width: null, height: null },
    );
    expect(
      extractImageDimensions(Buffer.from('not-an-image'), 'image/jpeg'),
    ).toEqual({ width: null, height: null });
    expect(
      extractImageDimensions(Buffer.from('not-a-webp'), 'image/webp'),
    ).toEqual({ width: null, height: null });
    expect(extractImageDimensions(Buffer.from([1, 2, 3]), 'image/gif')).toEqual(
      { width: null, height: null },
    );
  });
});
