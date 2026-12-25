import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds timer (cron) and webhook trigger columns to `test_cases`,
 * adds `WEBHOOK` to `eval_run_kind_enum`, and adds a partial index for due schedules.
 */
export class TestCaseTriggers1779950000000 implements MigrationInterface {
  public async up(qr: QueryRunner): Promise<void> {
    await qr.query(
      `ALTER TYPE "eval_run_kind_enum" ADD VALUE IF NOT EXISTS 'WEBHOOK'`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" ADD COLUMN IF NOT EXISTS "scheduleEnabled" boolean NOT NULL DEFAULT false`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" ADD COLUMN IF NOT EXISTS "scheduleCron" varchar(100)`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" ADD COLUMN IF NOT EXISTS "nextScheduledRunAt" timestamptz`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" ADD COLUMN IF NOT EXISTS "webhookEnabled" boolean NOT NULL DEFAULT false`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" ADD COLUMN IF NOT EXISTS "webhookTokenHash" varchar(64)`,
    );
    await qr.query(
      `CREATE INDEX IF NOT EXISTS "IDX_test_cases_due_schedule"
         ON "test_cases" ("nextScheduledRunAt")
         WHERE "enabled" = true AND "scheduleEnabled" = true AND "nextScheduledRunAt" IS NOT NULL`,
    );
  }

  public async down(qr: QueryRunner): Promise<void> {
    await qr.query(`DROP INDEX IF EXISTS "IDX_test_cases_due_schedule"`);
    await qr.query(
      `ALTER TABLE "test_cases" DROP COLUMN IF EXISTS "webhookTokenHash"`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" DROP COLUMN IF EXISTS "webhookEnabled"`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" DROP COLUMN IF EXISTS "nextScheduledRunAt"`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" DROP COLUMN IF EXISTS "scheduleCron"`,
    );
    await qr.query(
      `ALTER TABLE "test_cases" DROP COLUMN IF EXISTS "scheduleEnabled"`,
    );
    // Postgres does not support dropping enum values in place.
  }
}
