import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * eval-svc-2 — Fix the index mismatch on `runs`.
 *
 * All three run-history read paths (listForTestCase, getLatestForTestCase,
 * getLatestForTestCases) order and paginate by `createdAt`, but the only
 * existing indexes cover `startedAt` — a different column that is NULL for
 * PENDING runs. This migration:
 *   1. Adds the index that actually covers the query pattern.
 *   2. Drops the two dead `startedAt` indexes, which cover no current query
 *      path and add write overhead without benefit.
 */
export class RunsCreatedAtIndex1779800000000 implements MigrationInterface {
  name = 'RunsCreatedAtIndex1779800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX "idx_runs_testcase_created" ON "runs" ("testCaseId", "createdAt" DESC)`,
    );
    // The startedAt indexes cover no current query path — drop them to avoid
    // misleading future devs and reduce write overhead.
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_runs_testcase_started"`,
    );
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_runs_status_started"`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "idx_runs_testcase_created"`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_runs_testcase_started" ON "runs" ("testCaseId", "startedAt" DESC)`,
    );
    await queryRunner.query(
      `CREATE INDEX "idx_runs_status_started" ON "runs" ("status", "startedAt" DESC)`,
    );
  }
}
