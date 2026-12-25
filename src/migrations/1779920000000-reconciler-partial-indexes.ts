import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds partial indexes matching the periodic reconciler and lost-cell recovery
 * predicates so neither cron triggers a full sequential scan over historical
 * runs or run_cells rows.
 */
export class ReconcilerPartialIndexes1779920000000 implements MigrationInterface {
  name = 'ReconcilerPartialIndexes1779920000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_runs_status_running
        ON runs (id)
        WHERE status = 'RUNNING'::eval_run_status_enum
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS idx_run_cells_open_status
        ON run_cells (status)
        WHERE status IN ('PENDING'::eval_run_cell_status_enum, 'RUNNING'::eval_run_cell_status_enum)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS idx_run_cells_open_status`);
    await queryRunner.query(`DROP INDEX IF EXISTS idx_runs_status_running`);
  }
}
