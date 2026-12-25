import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds optional per-test-case judge model override columns to `test_cases`.
 * When both are null (default), runs use the global default judge from `eval_settings`.
 */
export class TestCaseJudgeOverride1779940000000 implements MigrationInterface {
  public async up(qr: QueryRunner): Promise<void> {
    await qr.query(
      `ALTER TABLE "test_cases" ADD COLUMN IF NOT EXISTS "judgeModelProvider" varchar(32)`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" ADD COLUMN IF NOT EXISTS "judgeModelId" varchar(200)`,
    );
  }

  public async down(qr: QueryRunner): Promise<void> {
    await qr.query(
      `ALTER TABLE "test_cases" DROP COLUMN IF EXISTS "judgeModelId"`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" DROP COLUMN IF EXISTS "judgeModelProvider"`,
    );
  }
}
