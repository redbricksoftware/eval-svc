import { MigrationInterface, QueryRunner } from 'typeorm';

export class RunCellsUnique1748044800000 implements MigrationInterface {
  name = 'RunCellsUnique1748044800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE UNIQUE INDEX uniq_run_cells_run_provider_model
         ON run_cells ("runId", provider, "modelId")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX uniq_run_cells_run_provider_model`,
    );
  }
}
