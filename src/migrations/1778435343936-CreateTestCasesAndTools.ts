import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateTestCasesAndTools1778435343936 implements MigrationInterface {
  name = 'CreateTestCasesAndTools1778435343936';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "test_case_tools" ("id" uuid NOT NULL, "testCaseId" uuid NOT NULL, "name" character varying(200) NOT NULL, "description" text NOT NULL, "inputSchema" jsonb NOT NULL, "ordering" integer NOT NULL DEFAULT '0', CONSTRAINT "PK_281bf28bd9ffff543db7177d4c7" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_test_case_tools_unique_name" ON "test_case_tools" ("testCaseId", "name") `,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."test_cases_inputtype_enum" AS ENUM('JSON', 'TEXT')`,
    );
    await queryRunner.query(
      `CREATE TABLE "test_cases" ("id" uuid NOT NULL, "name" character varying(200) NOT NULL, "description" text, "inputType" "public"."test_cases_inputtype_enum" NOT NULL, "inputs" jsonb NOT NULL, "expectedToolName" character varying(200) NOT NULL, "expectedArgs" jsonb NOT NULL, "validationRules" jsonb NOT NULL, "payloadJudge" jsonb, "tags" text array NOT NULL DEFAULT '{}'::text[], "enabled" boolean NOT NULL DEFAULT true, "createdBy" character varying(64), "updatedBy" character varying(64), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_39eb2dc90c54d7a036b015f05c4" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_test_cases_enabled_tags" ON "test_cases" ("enabled", "tags") `,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_test_cases_name" ON "test_cases" ("name") `,
    );
    await queryRunner.query(
      `ALTER TABLE "test_case_tools" ADD CONSTRAINT "FK_72007b10c7846460859e5b60976" FOREIGN KEY ("testCaseId") REFERENCES "test_cases"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "test_case_tools" DROP CONSTRAINT "FK_72007b10c7846460859e5b60976"`,
    );
    await queryRunner.query(`DROP INDEX "public"."IDX_test_cases_name"`);
    await queryRunner.query(
      `DROP INDEX "public"."IDX_test_cases_enabled_tags"`,
    );
    await queryRunner.query(`DROP TABLE "test_cases"`);
    await queryRunner.query(`DROP TYPE "public"."test_cases_inputtype_enum"`);
    await queryRunner.query(
      `DROP INDEX "public"."IDX_test_case_tools_unique_name"`,
    );
    await queryRunner.query(`DROP TABLE "test_case_tools"`);
  }
}
