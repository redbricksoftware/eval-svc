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

function key(): Buffer {
  const hex = process.env.EVAL_ENCRYPTION_KEY;
  if (!hex || hex.length !== 64) {
    throw new Error(
      'EVAL_ENCRYPTION_KEY must be a 64-char (32-byte) hex string',
    );
  }
  return Buffer.from(hex, 'hex');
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
