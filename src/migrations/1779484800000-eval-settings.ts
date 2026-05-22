import { MigrationInterface, QueryRunner } from 'typeorm';

export class EvalSettings1779484800000 implements MigrationInterface {
  name = 'EvalSettings1779484800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "eval_settings" (
        "id" uuid PRIMARY KEY,
        "judgeModelProvider" eval_provider_enum NOT NULL,
        "judgeModelId" varchar(200) NOT NULL,
        "ollamaBaseUrl" varchar(500),
        "anthropicApiKey" text,
        "openaiApiKey" text,
        "geminiApiKey" text,
        "updatedAt" timestamptz NOT NULL DEFAULT now()
      );
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "eval_settings"`);
  }
}
