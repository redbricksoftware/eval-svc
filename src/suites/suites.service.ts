import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type {
  EvalProviderENUM,
  SuiteModelSummaryDTO,
  SuiteSummaryDTO,
} from '@redbricksoftware/eval-svc-sdk/types';
import { TestCaseEntity } from '../test-cases/entities/test-case.entity.js';

const MAX_TAG_LENGTH = 64;

interface AggRow {
  provider: EvalProviderENUM;
  modelId: string;
  totalCells: string | number;
  passedCells: string | number;
  failedCells: string | number;
  erroredCells: string | number;
  avgLatencyMs: string | number | null;
  totalCostUsd: string | number | null;
}

@Injectable()
export class SuitesService {
  constructor(
    @InjectRepository(TestCaseEntity)
    private readonly testCases: Repository<TestCaseEntity>,
  ) {}

  async getSummary(rawTag: string | undefined): Promise<SuiteSummaryDTO> {
    const tag = (rawTag ?? '').trim();
    if (!tag) {
      throw new BadRequestException('tag query parameter is required');
    }
    if (tag.length > MAX_TAG_LENGTH) {
      throw new BadRequestException(
        `tag query parameter exceeds maximum length of ${MAX_TAG_LENGTH}`,
      );
    }

    const matchingCases = await this.testCases
      .createQueryBuilder('tc')
      .select('tc.id', 'id')
      .where('tc.tags @> ARRAY[:tag]::text[]', { tag })
      .getRawMany<{ id: string }>();

    if (matchingCases.length === 0) {
      return {
        tag,
        testCaseCount: 0,
        latestRunCount: 0,
        models: [],
      };
    }

    const testCaseIds = matchingCases.map((row) => row.id);

    const latestCountRows = await this.testCases.query<
      Array<{ count: string | number }>
    >(
      `SELECT COUNT(*) AS count
         FROM (
           SELECT DISTINCT ON ("testCaseId") id
             FROM runs
            WHERE "testCaseId" = ANY($1::uuid[])
            ORDER BY "testCaseId" ASC, "createdAt" DESC, id DESC
         ) latest_runs`,
      [testCaseIds],
    );
    const latestRunCount = Number(latestCountRows[0]?.count ?? 0);

    if (latestRunCount === 0) {
      return {
        tag,
        testCaseCount: testCaseIds.length,
        latestRunCount: 0,
        models: [],
      };
    }

    const aggRows = await this.testCases.query<AggRow[]>(
      `WITH latest_runs AS (
         SELECT DISTINCT ON (r."testCaseId") r.id
           FROM runs r
          WHERE r."testCaseId" = ANY($1::uuid[])
          ORDER BY r."testCaseId" ASC, r."createdAt" DESC, r.id DESC
       )
       SELECT
         c.provider                                                              AS provider,
         c."modelId"                                                             AS "modelId",
         COUNT(*)                                                                AS "totalCells",
         COUNT(*) FILTER (WHERE c.status = 'PASSED'::eval_run_cell_status_enum)  AS "passedCells",
         COUNT(*) FILTER (WHERE c.status = 'FAILED'::eval_run_cell_status_enum)  AS "failedCells",
         COUNT(*) FILTER (WHERE c.status = 'ERRORED'::eval_run_cell_status_enum) AS "erroredCells",
         AVG(c."latencyMs")                                                      AS "avgLatencyMs",
         COALESCE(SUM(c."costUsd"), 0)                                           AS "totalCostUsd"
       FROM run_cells c
       INNER JOIN latest_runs lr ON lr.id = c."runId"
       GROUP BY c.provider, c."modelId"
       ORDER BY c.provider ASC, c."modelId" ASC`,
      [testCaseIds],
    );

    const models: SuiteModelSummaryDTO[] = aggRows.map((row) => {
      const totalCells = Number(row.totalCells);
      const passedCells = Number(row.passedCells);
      const failedCells = Number(row.failedCells);
      const erroredCells = Number(row.erroredCells);
      return {
        provider: row.provider,
        modelId: row.modelId,
        totalCells,
        passedCells,
        failedCells,
        erroredCells,
        passRate: totalCells > 0 ? passedCells / totalCells : 0,
        errorRate: totalCells > 0 ? erroredCells / totalCells : 0,
        avgLatencyMs: Number(row.avgLatencyMs ?? 0),
        totalCostUsd: Number(row.totalCostUsd ?? 0),
      };
    });

    return {
      tag,
      testCaseCount: testCaseIds.length,
      latestRunCount,
      models,
    };
  }
}
