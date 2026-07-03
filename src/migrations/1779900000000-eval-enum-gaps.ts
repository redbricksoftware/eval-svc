import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * EVALSVC-ARCH-004 — shared-dto's eval enums declare three labels that were
 * never added to their Postgres enum types: EvalRunStatusENUM.ABORTED,
 * EvalRunCellStatusENUM.SKIPPED (CostGuard-drained cell), and
 * EvalRunKindENUM.DRY_RUN. Nothing writes these values today (a persist
 * attempt would crash at runtime with "invalid input value for enum"), but
 * runs.controller.ts already treats ABORTED as a terminal SSE status and
 * eval-svc-ui already renders a SKIPPED badge — the TS/UI contract advertises
 * states the database cannot yet store. Additive-only; forward-only (Postgres
 * cannot drop enum values, so down() is a no-op documented below).
 */
export class EvalEnumGaps1779900000000 implements MigrationInterface {
  name = 'EvalEnumGaps1779900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "eval_run_status_enum" ADD VALUE IF NOT EXISTS 'ABORTED'`,
    );
    await queryRunner.query(
      `ALTER TYPE "eval_run_cell_status_enum" ADD VALUE IF NOT EXISTS 'SKIPPED'`,
    );
    await queryRunner.query(
      `ALTER TYPE "eval_run_kind_enum" ADD VALUE IF NOT EXISTS 'DRY_RUN'`,
    );
  }

  public async down(): Promise<void> {
    // DOWN IS A NO-OP: Postgres cannot drop an enum value (no ALTER TYPE ...
    // DROP VALUE). Acceptable pre-launch (test DBs are disposable). When
    // squashing to a baseline migration, do NOT preserve this file — start
    // the baseline's CREATE TYPE lists from the final enum values instead.
  }
}
