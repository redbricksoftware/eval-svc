import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

/**
 * AES-256-GCM helper for encrypting provider API keys at rest in the
 * `eval_settings` table. The key comes from `EVAL_ENCRYPTION_KEY` (a 64-char
 * / 32-byte hex string); the module refuses to operate if it is unset or the
 * wrong length so a misconfigured deploy fails fast rather than silently
 * storing plaintext.
 *
 * Wire format: `base64(iv[12]) : base64(tag[16]) : base64(ciphertext)`.
 */

// Wire-format segment byte lengths (AES-256-GCM): 96-bit IV, 128-bit auth tag.
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

function key(): Buffer {
  const hex = process.env.EVAL_ENCRYPTION_KEY;
  // M15: validate hex CONTENT, not just length. A 64-char value with non-hex
  // characters passes a length check but `Buffer.from(badHex, 'hex')` silently
  // truncates at the first invalid pair, yielding a <32-byte (weakened) key.
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(
      'EVAL_ENCRYPTION_KEY must be a 64-char (32-byte) hex string',
    );
  }
  const buf = Buffer.from(hex, 'hex');
  if (buf.length !== KEY_BYTES) {
    throw new Error(
      `EVAL_ENCRYPTION_KEY must decode to exactly ${KEY_BYTES} bytes`,
    );
  }
  return buf;
}

/**
 * H18: strict ciphertext-envelope detection. The previous heuristic only counted
 * colons, so a plaintext key containing two colons was misclassified as already
 * encrypted (left in plaintext forever, or crashed decrypt on a GCM tag
 * mismatch). A value is encrypted iff it is exactly three base64 segments AND
 * segment-1 decodes to a 12-byte IV AND segment-2 decodes to a 16-byte GCM tag.
 * Shared across the service decrypt path and the backfill migration so all three
 * call sites agree on what "encrypted" means.
 */
export function isEncrypted(value: string): boolean {
  const parts = value.split(':');
  if (parts.length !== 3) return false;
  const [ivB, tagB] = parts;
  // node's base64 decoder is lenient (it ignores stray chars), so we re-encode
  // and compare to confirm each segment is valid, canonical base64.
  const iv = Buffer.from(ivB, 'base64');
  const tag = Buffer.from(tagB, 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return false;
  return (
    iv.toString('base64') === ivB && tag.toString('base64') === tagB
  );
}

export function encryptKey(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    iv.toString('base64'),
    tag.toString('base64'),
    enc.toString('base64'),
  ].join(':');
}

/**
 * N5: encrypt a key for storage, tolerating null/empty (which pass through
 * unchanged so an unset key stays unset rather than becoming ciphertext of "").
 * Shared by EvalSettingsService.update and StartupSettingsSeeder so both encrypt
 * identically (the two used to carry private copies that could drift).
 */
export function encryptKeyForStorage(value: string | null): string | null {
  if (value === null || value === '') return value;
  return encryptKey(value);
}

export function decryptKey(stored: string): string {
  const parts = stored.split(':');
  if (parts.length !== 3) {
    throw new Error(
      'eval-key-crypto: malformed ciphertext (expected iv:tag:ct)',
    );
  }
  const [ivB, tagB, encB] = parts;
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key(),
    Buffer.from(ivB, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(tagB, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(encB, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * Validates `EVAL_ENCRYPTION_KEY` is present and well-formed. Call once at
 * boot so an unset/short key surfaces immediately instead of at first write.
 */
export function assertEvalEncryptionKey(): void {
  key();
}
