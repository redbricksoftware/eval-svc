import { MigrationInterface, QueryRunner } from 'typeorm';
import { encryptKey, decryptKey } from '../settings/crypto/eval-key-crypto.js';

/** True when the stored value is already in the `iv:tag:ct` envelope. */
function looksEncrypted(value: string): boolean {
  return value.split(':').length === 3;
}

/**
 * Backfills existing plaintext provider API keys in `eval_settings` to the
 * AES-256-GCM ciphertext envelope. Idempotent: a value that already looks
 * encrypted is left untouched, so re-running up() is safe.
 */
export class EncryptApiKeys1779600000000 implements MigrationInterface {
  public async up(qr: QueryRunner): Promise<void> {
    const rows = (await qr.query(
      `SELECT id, "anthropicApiKey", "openaiApiKey", "geminiApiKey" FROM eval_settings`,
    )) as Array<{
      id: string;
      anthropicApiKey: string | null;
      openaiApiKey: string | null;
      geminiApiKey: string | null;
    }>;
    for (const r of rows) {
      const enc = (v: string | null): string | null =>
        v && !looksEncrypted(v) ? encryptKey(v) : v;
      await qr.query(
        `UPDATE eval_settings SET "anthropicApiKey"=$1, "openaiApiKey"=$2, "geminiApiKey"=$3 WHERE id=$4`,
        [
          enc(r.anthropicApiKey),
          enc(r.openaiApiKey),
          enc(r.geminiApiKey),
          r.id,
        ],
      );
    }
  }

  public async down(qr: QueryRunner): Promise<void> {
    const rows = (await qr.query(
      `SELECT id, "anthropicApiKey", "openaiApiKey", "geminiApiKey" FROM eval_settings`,
    )) as Array<{
      id: string;
      anthropicApiKey: string | null;
      openaiApiKey: string | null;
      geminiApiKey: string | null;
    }>;
    for (const r of rows) {
      const dec = (v: string | null): string | null =>
        v && looksEncrypted(v) ? decryptKey(v) : v;
      await qr.query(
        `UPDATE eval_settings SET "anthropicApiKey"=$1, "openaiApiKey"=$2, "geminiApiKey"=$3 WHERE id=$4`,
        [
          dec(r.anthropicApiKey),
          dec(r.openaiApiKey),
          dec(r.geminiApiKey),
          r.id,
        ],
      );
    }
  }
}
