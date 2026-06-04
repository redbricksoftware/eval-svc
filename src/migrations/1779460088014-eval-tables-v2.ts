import { MigrationInterface, QueryRunner } from 'typeorm';

export class EvalTablesV21779460088014 implements MigrationInterface {
  name = 'EvalTablesV21779460088014';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Enums first
    await queryRunner.query(
      `CREATE TYPE "eval_type_enum" AS ENUM ('JSON_EXACT','JSON_SCHEMA_ONLY','JSON_REQUIRED_EXACT','JSON_REQUIRED_CLOSE','JSON_EXACT_SHAPE_CLOSE','AGENT')`,
    );
    await queryRunner.query(
      `CREATE TYPE "eval_run_kind_enum" AS ENUM ('MANUAL','SCHEDULED')`,
    );
    await queryRunner.query(
      `CREATE TYPE "eval_run_status_enum" AS ENUM ('PENDING','RUNNING','COMPLETED','FAILED')`,
    );
    await queryRunner.query(
      `CREATE TYPE "eval_run_cell_status_enum" AS ENUM ('PENDING','RUNNING','PASSED','FAILED','ERRORED')`,
    );
    await queryRunner.query(
      `CREATE TYPE "eval_provider_enum" AS ENUM ('ANTHROPIC','OPENAI','GEMINI','OLLAMA')`,
    );

    // test_cases
    await queryRunner.query(`
      CREATE TABLE "test_cases" (
        "id" uuid PRIMARY KEY,
        "name" varchar(200) NOT NULL UNIQUE,
        "description" text,
        "systemPrompt" text NOT NULL,
        "userPrompt" text NOT NULL,
        "inputData" text NOT NULL,
        "evalType" eval_type_enum NOT NULL,
        "expectedJson" jsonb,
        "evalPrompt" text,
        "models" jsonb NOT NULL,
        "fieldOverrides" jsonb,
        "tags" text[] NOT NULL DEFAULT '{}',
        "enabled" boolean NOT NULL DEFAULT true,
        "createdBy" varchar,
        "updatedBy" varchar,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now()
      )
    `);
    // This partial GIN index only activates for ArrayOverlap(tags) queries.
    // Unfiltered findAll (no tags) uses the PK; evalType/enabled filters scan.
    // If the corpus grows, add: CREATE INDEX ON test_cases (enabled, "evalType").
    await queryRunner.query(
      `CREATE INDEX "idx_test_cases_enabled_tags" ON "test_cases" USING GIN ("tags") WHERE "enabled" = true`,
    );

    // runs
    await queryRunner.query(`
      CREATE TABLE "runs" (
        "id" uuid PRIMARY KEY,
        "testCaseId" uuid NOT NULL REFERENCES "test_cases"("id") ON DELETE CASCADE,
        "testCaseSnapshot" jsonb NOT NULL,
        "kind" eval_run_kind_enum NOT NULL,
        "triggeredByUserId" varchar,
        "status" eval_run_status_enum NOT NULL DEFAULT 'PENDING',
        "totalCells" int NOT NULL DEFAULT 0,
        "completedCells" int NOT NULL DEFAULT 0,
        "passedCells" int NOT NULL DEFAULT 0,
        "failedCells" int NOT NULL DEFAULT 0,
        "erroredCells" int NOT NULL DEFAULT 0,
        "totalCostUsd" numeric(12,6) NOT NULL DEFAULT 0,
        "startedAt" timestamptz,
        "completedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "idx_runs_testcase_started" ON "runs" ("testCaseId", "startedAt" DESC)`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_runs_status_started" ON "runs" ("status", "startedAt" DESC)`,
    );

    // run_cells
    await queryRunner.query(`
      CREATE TABLE "run_cells" (
        "id" uuid PRIMARY KEY,
        "runId" uuid NOT NULL REFERENCES "runs"("id") ON DELETE CASCADE,
        "provider" eval_provider_enum NOT NULL,
        "modelId" varchar(200) NOT NULL,
        "status" eval_run_cell_status_enum NOT NULL DEFAULT 'PENDING',
        "capturedOutput" text,
        "capturedJson" jsonb,
        "judgeVerdict" jsonb,
        "diffSummary" jsonb,
        "tokensIn" int NOT NULL DEFAULT 0,
        "tokensOut" int NOT NULL DEFAULT 0,
        "latencyMs" int NOT NULL DEFAULT 0,
        "costUsd" numeric(12,6),
        "errorCode" varchar(80),
        "errorMessage" text,
        "attempt" int NOT NULL DEFAULT 0,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "completedAt" timestamptz
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "idx_run_cells_run_status" ON "run_cells" ("runId", "status")`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_run_cells_provider_model" ON "run_cells" ("provider", "modelId", "createdAt" DESC)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // N2: IF EXISTS so a re-run / partial revert doesn't throw (aligns with the
    // settings migration's DROP TABLE IF EXISTS).
    await queryRunner.query(`DROP TABLE IF EXISTS "run_cells"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "runs"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "test_cases"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "eval_provider_enum"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "eval_run_cell_status_enum"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "eval_run_status_enum"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "eval_run_kind_enum"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "eval_type_enum"`);
  }
}
