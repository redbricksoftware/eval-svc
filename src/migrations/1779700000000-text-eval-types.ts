import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * H15 — text-eval types.
 *
 * Renames the broken `AGENT` eval type to `RUBRIC` (requirements-grading
 * semantics are unchanged, so this is a pure rename preserving existing rows),
 * adds the new `TEXT_CLOSE` type (judge text output against a gold reference),
 * and adds the `expectedText` text column that holds that gold reference.
 *
 * Forward-only / non-destructive. Note: Postgres forbids USING a new enum value
 * in the same transaction that ADDs it — this migration only does DDL (no INSERT
 * referencing TEXT_CLOSE), so it is safe under TypeORM's transactional runner.
 */
export class TextEvalTypes1779700000000 implements MigrationInterface {
  public async up(qr: QueryRunner): Promise<void> {
    // PG10+ RENAME VALUE preserves every existing row pointing at the old label.
    await qr.query(
      `ALTER TYPE "eval_type_enum" RENAME VALUE 'AGENT' TO 'RUBRIC'`,
    );
    // Additive; IF NOT EXISTS keeps up() idempotent.
    await qr.query(
      `ALTER TYPE "eval_type_enum" ADD VALUE IF NOT EXISTS 'TEXT_CLOSE'`,
    );
    // Nullable home for a TEXT_CLOSE gold reference.
    await qr.query(`ALTER TABLE "test_cases" ADD COLUMN "expectedText" text`);
  }

  public async down(qr: QueryRunner): Promise<void> {
    await qr.query(
      `ALTER TABLE "test_cases" DROP COLUMN IF EXISTS "expectedText"`,
    );
    await qr.query(
      `ALTER TYPE "eval_type_enum" RENAME VALUE 'RUBRIC' TO 'AGENT'`,
    );
    // DOWN IS IRREVERSIBLE: Postgres cannot drop enum values. Rows already using
    // TEXT_CLOSE will reference a label that no longer maps to any TS enum value
    // after this down runs. Acceptable pre-launch (test DBs are disposable).
    // When squashing to a baseline migration, do NOT preserve this down path —
    // omit it and start from the final schema state.
  }
}
