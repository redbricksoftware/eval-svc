import {
  extractImageDimensions,
  hasValidImageMagicBytes,
} from './image-metadata.js';

describe('hasValidImageMagicBytes', () => {
  it('validates PNG, JPEG, and WebP signatures and rejects mismatches/unknown types', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(hasValidImageMagicBytes(png, 'image/png')).toBe(true);
    expect(hasValidImageMagicBytes(Buffer.from('no'), 'image/png')).toBe(false);

    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    expect(hasValidImageMagicBytes(jpg, 'image/jpeg')).toBe(true);
    expect(hasValidImageMagicBytes(png, 'image/jpeg')).toBe(false);

    const webp = Buffer.alloc(12);
    webp.write('RIFF', 0, 'ascii');
    webp.write('WEBP', 8, 'ascii');
    expect(hasValidImageMagicBytes(webp, 'image/webp')).toBe(true);
    expect(
      hasValidImageMagicBytes(Buffer.from('RIFF1234XXXX'), 'image/webp'),
    ).toBe(false);

    expect(hasValidImageMagicBytes(png, 'image/gif')).toBe(false);
  });
});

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

  it('parses WebP VP8 lossy chunk dimensions and rejects invalid start code/short buffers', () => {
    const buf = Buffer.alloc(30);
    buf.write('RIFF', 0, 'ascii');
    buf.write('WEBP', 8, 'ascii');
    buf.write('VP8 ', 12, 'ascii');
    buf[23] = 0x9d;
    buf[24] = 0x01;
    buf[25] = 0x2a;
    buf.writeUInt16LE(320, 26);
    buf.writeUInt16LE(240, 28);
    expect(extractImageDimensions(buf, 'image/webp')).toEqual({
      width: 320,
      height: 240,
    });

    const badVp8 = Buffer.from(buf);
    badVp8[23] = 0x00;
    expect(extractImageDimensions(badVp8, 'image/webp')).toEqual({
      width: null,
      height: null,
    });

    const shortVp8x = Buffer.alloc(24);
    shortVp8x.write('RIFF', 0, 'ascii');
    shortVp8x.write('WEBP', 8, 'ascii');
    shortVp8x.write('VP8X', 12, 'ascii');
    expect(extractImageDimensions(shortVp8x, 'image/webp')).toEqual({
      width: null,
      height: null,
    });

    const unknownChunk = Buffer.alloc(24);
    unknownChunk.write('RIFF', 0, 'ascii');
    unknownChunk.write('WEBP', 8, 'ascii');
    unknownChunk.write('ANIM', 12, 'ascii');
    expect(extractImageDimensions(unknownChunk, 'image/webp')).toEqual({
      width: null,
      height: null,
    });
  });

  it('stops gracefully at JPEG SOS marker or non-marker padding without SOF', () => {
    const sosBuf = Buffer.from([
      0xff,
      0xd8, // SOI
      0x00,
      0x00, // padding bytes before marker
      0xff,
      0xd0, // standalone RST0
      0xff,
      0xda, // SOS
      0x00,
      0x08,
      0x00,
      0x00,
    ]);
    expect(extractImageDimensions(sosBuf, 'image/jpeg')).toEqual({
      width: null,
      height: null,
    });
  });
});
