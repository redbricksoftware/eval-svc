import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds content-addressed binary attachment storage (`eval_attachments`) keyed
 * by `sha256`, and a lightweight JSONB `attachments` reference list on
 * `test_cases` (default `[]`).
 */
export class EvalAttachments1779960000000 implements MigrationInterface {
  public async up(qr: QueryRunner): Promise<void> {
    await qr.query(`
      CREATE TABLE IF NOT EXISTS "eval_attachments" (
        "id" uuid PRIMARY KEY,
        "sha256" varchar(64) NOT NULL UNIQUE,
        "mimeType" varchar(64) NOT NULL,
        "byteSize" integer NOT NULL,
        "width" integer,
        "height" integer,
        "filename" varchar(255),
        "data" bytea NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await qr.query(
      `ALTER TABLE "test_cases" ADD COLUMN IF NOT EXISTS "attachments" jsonb NOT NULL DEFAULT '[]'::jsonb`,
    );
  }

  public async down(qr: QueryRunner): Promise<void> {
    await qr.query(
      `ALTER TABLE "test_cases" DROP COLUMN IF EXISTS "attachments"`,
    );
    await qr.query(`DROP TABLE IF EXISTS "eval_attachments"`);
  }
}
