import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds structured output contract fields to `test_cases`:
 * - outputFormat: JSON | XML | TEXT (nullable for backward compatibility)
 * - outputSchema: JSON Schema object sent to model (separate from expectedJson)
 * - outputSample: illustrative sample output/template (e.g. XML/JSON/Text)
 * - outputEnforcement: NONE | NATIVE | PROMPT (default NONE)
 */
export class OutputContractFields1779930000000 implements MigrationInterface {
  public async up(qr: QueryRunner): Promise<void> {
    await qr.query(
      `ALTER TABLE "test_cases" ADD COLUMN IF NOT EXISTS "outputFormat" varchar(16)`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" ADD COLUMN IF NOT EXISTS "outputSchema" jsonb`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" ADD COLUMN IF NOT EXISTS "outputSample" text`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" ADD COLUMN IF NOT EXISTS "outputEnforcement" varchar(16) NOT NULL DEFAULT 'NONE'`,
    );
  }

  public async down(qr: QueryRunner): Promise<void> {
    await qr.query(
      `ALTER TABLE "test_cases" DROP COLUMN IF EXISTS "outputEnforcement"`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" DROP COLUMN IF EXISTS "outputSample"`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" DROP COLUMN IF EXISTS "outputSchema"`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" DROP COLUMN IF EXISTS "outputFormat"`,
    );
  }
}
