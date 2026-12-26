export interface ImageDimensions {
  width: number | null;
  height: number | null;
}

const NULL_DIMENSIONS: ImageDimensions = { width: null, height: null };

/**
 * Validates leading file-signature magic bytes against the declared image MIME type.
 */
export function hasValidImageMagicBytes(
  buffer: Buffer,
  mimeType: string,
): boolean {
  switch (mimeType) {
    case 'image/png':
      return (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
      );
    case 'image/jpeg':
      return (
        buffer.length >= 3 &&
        buffer[0] === 0xff &&
        buffer[1] === 0xd8 &&
        buffer[2] === 0xff
      );
    case 'image/webp':
      return (
        buffer.length >= 12 &&
        buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP'
      );
    default:
      return false;
  }
}

/**
 * Zero-dependency header parser for PNG, JPEG, and WebP dimensions.
 * Returns `{ width: null, height: null }` gracefully when the buffer is too
 * short or does not contain a recognizable dimension header.
 */
export function extractImageDimensions(
  buffer: Buffer,
  mimeType: string,
): ImageDimensions {
  switch (mimeType) {
    case 'image/png':
      return parsePngDimensions(buffer);
    case 'image/jpeg':
      return parseJpegDimensions(buffer);
    case 'image/webp':
      return parseWebpDimensions(buffer);
    default:
      return NULL_DIMENSIONS;
  }
}

function parsePngDimensions(buf: Buffer): ImageDimensions {
  // 8-byte signature + 4-byte length + 'IHDR' + 4-byte width + 4-byte height = 24 bytes.
  if (buf.length < 24) return NULL_DIMENSIONS;
  const isPngSig =
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a;
  if (!isPngSig) return NULL_DIMENSIONS;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return NULL_DIMENSIONS;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width === 0 || height === 0) return NULL_DIMENSIONS;
  return { width, height };
}

function isJpegSofMarker(marker: number): boolean {
  // SOF0..SOF15 except DHT (0xC4), JPG (0xC8), and DAC (0xCC).
  return (
    marker >= 0xc0 &&
    marker <= 0xcf &&
    marker !== 0xc4 &&
    marker !== 0xc8 &&
    marker !== 0xcc
  );
}

function parseJpegDimensions(buf: Buffer): ImageDimensions {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return NULL_DIMENSIONS;
  }
  let offset = 2;
  while (offset + 3 < buf.length) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) break;
    const marker = buf[offset];
    offset += 1;
    // Standalone markers without a length payload.
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01) continue;
    if (marker >= 0xd0 && marker <= 0xd7) continue;
    if (marker === 0xda) break; // SOS — image data starts here.
    if (offset + 1 >= buf.length) break;
    const segmentLength = buf.readUInt16BE(offset);
    if (segmentLength < 2) break;
    if (isJpegSofMarker(marker)) {
      if (offset + 6 >= buf.length) return NULL_DIMENSIONS;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width === 0 || height === 0) return NULL_DIMENSIONS;
      return { width, height };
    }
    offset += segmentLength;
  }
  return NULL_DIMENSIONS;
}

function parseWebpDimensions(buf: Buffer): ImageDimensions {
  if (buf.length < 21) return NULL_DIMENSIONS;
  if (
    buf.toString('ascii', 0, 4) !== 'RIFF' ||
    buf.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    return NULL_DIMENSIONS;
  }
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    if (buf.length < 30) return NULL_DIMENSIONS;
    const width = 1 + buf.readUIntLE(24, 3);
    const height = 1 + buf.readUIntLE(27, 3);
    return width > 0 && height > 0 ? { width, height } : NULL_DIMENSIONS;
  }
  if (chunk === 'VP8 ') {
    // 12-byte RIFF/WEBP + 8-byte chunk header + 3-byte frame tag + 3-byte start code + 2+2 byte dims.
    if (buf.length < 30) return NULL_DIMENSIONS;
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) {
      return NULL_DIMENSIONS;
    }
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : NULL_DIMENSIONS;
  }
  if (chunk === 'VP8L') {
    // 12-byte RIFF/WEBP + 8-byte chunk header + 1-byte signature 0x2f + 4-byte packed dims.
    if (buf.length < 25 || buf[20] !== 0x2f) return NULL_DIMENSIONS;
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : NULL_DIMENSIONS;
  }
  return NULL_DIMENSIONS;
}
