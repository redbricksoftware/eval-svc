import { MigrationInterface, QueryRunner } from 'typeorm';

export class RunCellsUnique1779500000000 implements MigrationInterface {
  name = 'RunCellsUnique1779500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE UNIQUE INDEX uniq_run_cells_run_provider_model
         ON run_cells ("runId", provider, "modelId")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // N2: IF EXISTS so a re-run / partial revert doesn't throw (aligns with the
    // settings migration's DROP TABLE IF EXISTS).
    await queryRunner.query(
      `DROP INDEX IF EXISTS uniq_run_cells_run_provider_model`,
    );
  }
}
