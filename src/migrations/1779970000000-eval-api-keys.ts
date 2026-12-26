import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds standalone RBAC API key storage (`eval_api_keys`) for the external
 * Admin Configuration MCP Server (`src/mcp/`). Keys are stored as a SHA-256
 * digest (for O(1) lookup) plus a salted scrypt hash (verified in constant time).
 */
export class EvalApiKeys1779970000000 implements MigrationInterface {
  public async up(qr: QueryRunner): Promise<void> {
    await qr.query(`
      CREATE TABLE IF NOT EXISTS "eval_api_keys" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "name" text NOT NULL,
        "key_prefix" text NOT NULL,
        "key_hash" text NOT NULL,
        "key_digest" text NULL,
        "role" varchar(32) NOT NULL,
        "scopes" text[] NULL,
        "last_used_at" timestamptz NULL,
        "revoked_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now(),
        "updated_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await qr.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_eval_api_keys_active_name"
        ON "eval_api_keys" ("name")
        WHERE "revoked_at" IS NULL
    `);
    await qr.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_eval_api_keys_active_digest"
        ON "eval_api_keys" ("key_digest")
        WHERE "revoked_at" IS NULL
    `);
    await qr.query(`
      CREATE INDEX IF NOT EXISTS "idx_eval_api_keys_active_prefix"
        ON "eval_api_keys" ("key_prefix")
        WHERE "revoked_at" IS NULL
    `);
  }

  public async down(qr: QueryRunner): Promise<void> {
    await qr.query(`DROP TABLE IF EXISTS "eval_api_keys"`);
  }
}
