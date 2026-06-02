import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { RunDTO } from '@kineticflux/shared-dto/eval/run.dto';
import { EvalRunKindENUM } from '@kineticflux/shared-dto/enums/eval-run-kind.enum';
import { EvalRunStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-status.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-cell-status.enum';
import { RunEntity } from './entities/run.entity.js';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity.js';
import { TestCasesService } from '../test-cases/test-cases.service.js';
import { EvalCellQueueService } from '../workers/eval-cell-queue.service.js';
import { DryRunCostGuard } from '../costCalculator/dry-run-cost-guard.js';
import { assertRunWithinCeiling } from '../costCalculator/estimate-run-cost.js';

export interface PageResult<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ListOpts {
  limit?: number;
  cursor?: string;
}

export interface CounterDeltas {
  completedDelta: number;
  passedDelta: number;
  failedDelta: number;
  erroredDelta: number;
  costDelta: number;
}

@Injectable()
export class RunsService {
  constructor(
    @InjectRepository(RunEntity)
    private readonly runs: Repository<RunEntity>,
    @InjectRepository(RunCellEntity)
    private readonly cells: Repository<RunCellEntity>,
    private readonly testCasesService: TestCasesService,
    private readonly queueService: EvalCellQueueService,
    private readonly costGuard: DryRunCostGuard,
  ) {}

  async createForTestCase(
    testCaseId: string,
    userId: string | null,
  ): Promise<{ runId: string }> {
    const testCase = await this.testCasesService.findById(testCaseId);

    // Pre-flight cost ceiling: refuse the whole run before persisting anything
    // if any model's estimated cost exceeds EVAL_HARD_CEILING_MAX_USD. Throws
    // DryRunCostGuardError (mapped to 400 by the controller layer).
    await assertRunWithinCeiling(this.costGuard, testCase, testCase.models);

    const runId = uuidv7();
    const now = new Date();

    await this.runs.manager.transaction(async (em) => {
      const run = em.create(RunEntity, {
        id: runId,
        testCaseId,
        testCaseSnapshot: testCase,
        kind: EvalRunKindENUM.MANUAL,
        triggeredByUserId: userId,
        status: EvalRunStatusENUM.PENDING,
        totalCells: testCase.models.length,
        completedCells: 0,
        passedCells: 0,
        failedCells: 0,
        erroredCells: 0,
        totalCostUsd: 0,
        startedAt: null,
        completedAt: null,
        createdAt: now,
      });
      await em.save(run);

      // Create one run_cell per model
      for (const model of testCase.models) {
        const cell = em.create(RunCellEntity, {
          id: uuidv7(),
          runId,
          provider: model.provider,
          modelId: model.modelId,
          status: EvalRunCellStatusENUM.PENDING,
          capturedOutput: null,
          capturedJson: null,
          judgeVerdict: null,
          diffSummary: null,
          tokensIn: 0,
          tokensOut: 0,
          latencyMs: 0,
          costUsd: null,
          errorCode: null,
          errorMessage: null,
          attempt: 0,
          createdAt: now,
          completedAt: null,
        });
        await em.save(cell);
      }
    });

    // Enqueue cell jobs after transaction — route each cell to its provider's
    // sub-queue so per-provider rate limiters apply (spec §10).
    const savedCells = await this.cells.find({ where: { runId } });
    for (const cell of savedCells) {
      await this.queueService.enqueueCell(
        { cellId: cell.id, runId },
        cell.provider,
      );
    }

    return { runId };
  }

  async getById(id: string): Promise<RunDTO> {
    const run = await this.runs.findOne({ where: { id } });
    if (!run) throw new NotFoundException(`run ${id} not found`);
    return this.toDTO(run);
  }

  async listForTestCase(
    testCaseId: string,
    opts: ListOpts,
  ): Promise<PageResult<RunDTO>> {
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    const qb = this.runs
      .createQueryBuilder('r')
      .where('r."testCaseId" = :testCaseId', { testCaseId })
      .orderBy('r."createdAt"', 'DESC')
      .take(limit + 1);

    if (opts.cursor) {
      // L3: the cursor is an opaque, client-supplied base64-encoded createdAt
      // ISO string. A malformed value (bad base64, or base64 of non-date text)
      // previously decoded to garbage and either returned wrong rows or 500'd
      // when Postgres rejected the timestamp. Validate it round-trips to a real
      // date and reject with 400 otherwise.
      const cursorDate = this.decodeCursor(opts.cursor);
      qb.andWhere('r."createdAt" < :cursor', { cursor: cursorDate });
    }

    const items = await qb.getMany();
    const hasMore = items.length > limit;
    const sliced = hasMore ? items.slice(0, limit) : items;
    const nextCursor = hasMore
      ? Buffer.from(sliced[sliced.length - 1].createdAt.toISOString()).toString(
          'base64',
        )
      : null;

    return { items: sliced.map((r) => this.toDTO(r)), nextCursor };
  }

  /**
   * L3: decode + validate a pagination cursor. The cursor is the base64 of a
   * createdAt ISO string (see the nextCursor encoding below). We reject any
   * value that isn't valid base64 of a parseable date with a BadRequestException
   * (400) rather than letting bad input reach Postgres as a 500.
   */
  private decodeCursor(cursor: string): string {
    let decoded: string;
    try {
      // base64url-safe check: Buffer is lenient, so re-encode and compare to
      // catch non-base64 input that Buffer would otherwise silently mangle.
      decoded = Buffer.from(cursor, 'base64').toString('utf8');
      if (Buffer.from(decoded, 'utf8').toString('base64') !== cursor) {
        throw new Error('cursor is not valid base64');
      }
    } catch {
      throw new BadRequestException('invalid pagination cursor');
    }
    const ms = Date.parse(decoded);
    if (Number.isNaN(ms)) {
      throw new BadRequestException('invalid pagination cursor');
    }
    return decoded;
  }

  async getLatestForTestCase(testCaseId: string): Promise<RunDTO | null> {
    const run = await this.runs.findOne({
      where: { testCaseId },
      order: { createdAt: 'DESC' },
    });
    if (!run) return null;
    return this.toDTO(run);
  }

  /**
   * Batch variant of getLatestForTestCase: returns the latest run for each of
   * the supplied test-case ids in a SINGLE query, eliminating the per-row N+1
   * the test-cases list page would otherwise issue (one GET per row → 20-100
   * parallel requests per page).
   *
   * Uses Postgres DISTINCT ON (testCaseId): ordering by testCaseId then
   * createdAt DESC, DISTINCT ON keeps the first (newest) row per test case — a
   * single grouped scan, NOT a loop. Test cases with no runs simply don't
   * appear in the result; the caller treats a missing id as "no runs yet".
   */
  async getLatestForTestCases(testCaseIds: string[]): Promise<RunDTO[]> {
    // Short-circuit before touching the DB: an empty IN () is both wasteful and
    // a SQL hazard.
    const uniqueIds = [...new Set(testCaseIds)];
    if (uniqueIds.length === 0) return [];

    const runs = await this.runs
      .createQueryBuilder('r')
      .distinctOn(['r.testCaseId'])
      .where('r."testCaseId" IN (:...testCaseIds)', { testCaseIds: uniqueIds })
      .orderBy('r.testCaseId', 'ASC')
      .addOrderBy('r.createdAt', 'DESC')
      .getMany();

    return runs.map((r) => this.toDTO(r));
  }

  async markRunning(id: string): Promise<void> {
    await this.runs.update(id, {
      status: EvalRunStatusENUM.RUNNING,
      startedAt: new Date(),
    });
  }

  /**
   * Reset the run back to RUNNING and zero-out all cumulative counters
   * (completed/passed/failed/errored) in preparation for a per-cell rerun.
   * totalCells is intentionally untouched — it describes the shape of the run
   * (number of cells), not a cumulative history count.
   * finalize() will rebuild the counters from run_cells aggregation, so the
   * incremental deltas applied by the worker before finalize runs are
   * harmless — they are overwritten atomically.
   */
  async resetForRerun(id: string): Promise<void> {
    await this.runs.update(id, {
      status: EvalRunStatusENUM.RUNNING,
      completedCells: 0,
      passedCells: 0,
      failedCells: 0,
      erroredCells: 0,
      completedAt: null,
    });
  }

  async incrementTotalCells(id: string, delta: number): Promise<void> {
    await this.runs.query(
      `UPDATE runs SET "totalCells" = "totalCells" + $1 WHERE id = $2`,
      [delta, id],
    );
  }

  async incrementCounters(id: string, deltas: CounterDeltas): Promise<void> {
    await this.runs.query(
      `UPDATE runs SET
        "completedCells" = "completedCells" + $1,
        "passedCells" = "passedCells" + $2,
        "failedCells" = "failedCells" + $3,
        "erroredCells" = "erroredCells" + $4,
        "totalCostUsd" = "totalCostUsd" + $5
      WHERE id = $6`,
      [
        deltas.completedDelta,
        deltas.passedDelta,
        deltas.failedDelta,
        deltas.erroredDelta,
        deltas.costDelta,
        id,
      ],
    );
  }

  async finalize(id: string): Promise<void> {
    // Recompute all counters from run_cells aggregation rather than relying on
    // incremental worker updates. This makes finalize idempotent and safe for
    // per-cell reruns: the worker may have accumulated double-counts in the
    // interim, but finalize always resets to the ground truth before setting
    // terminal status. The CASE expression: all cells errored → FAILED, otherwise
    // → COMPLETED. The WHERE id = $1 guard makes this a safe no-op if the run
    // doesn't exist.
    await this.runs.query(
      `UPDATE runs r
       SET
         "completedCells" = agg."completedCells",
         "passedCells"    = agg."passedCells",
         "failedCells"    = agg."failedCells",
         "erroredCells"   = agg."erroredCells",
         "totalCostUsd"   = agg."totalCostUsd",
         status = CASE
           WHEN agg."erroredCells" > 0 AND agg."erroredCells" = r."totalCells" THEN $2::eval_run_status_enum
           ELSE $3::eval_run_status_enum
         END,
         "completedAt" = NOW()
       FROM (
         SELECT
           COUNT(*)                                                              AS "completedCells",
           COUNT(*) FILTER (WHERE status = 'PASSED'::eval_run_cell_status_enum) AS "passedCells",
           COUNT(*) FILTER (WHERE status = 'FAILED'::eval_run_cell_status_enum) AS "failedCells",
           COUNT(*) FILTER (WHERE status = 'ERRORED'::eval_run_cell_status_enum) AS "erroredCells",
           COALESCE(SUM("costUsd"), 0)                                          AS "totalCostUsd"
         FROM run_cells
         WHERE "runId" = $1
           AND status IN ('PASSED'::eval_run_cell_status_enum, 'FAILED'::eval_run_cell_status_enum, 'ERRORED'::eval_run_cell_status_enum)
       ) agg
       WHERE r.id = $1`,
      [id, EvalRunStatusENUM.FAILED, EvalRunStatusENUM.COMPLETED],
    );
  }

  toDTO(run: RunEntity): RunDTO {
    const dto = new RunDTO();
    dto.id = run.id;
    dto.testCaseId = run.testCaseId;
    dto.testCaseSnapshot = run.testCaseSnapshot;
    dto.kind = run.kind;
    dto.triggeredByUserId = run.triggeredByUserId;
    dto.status = run.status;
    dto.totalCells = run.totalCells;
    dto.completedCells = run.completedCells;
    dto.passedCells = run.passedCells;
    dto.failedCells = run.failedCells;
    dto.erroredCells = run.erroredCells;
    dto.totalCostUsd = Number(run.totalCostUsd);
    dto.startedAt = run.startedAt ? run.startedAt.toISOString() : null;
    dto.completedAt = run.completedAt ? run.completedAt.toISOString() : null;
    dto.createdAt = run.createdAt.toISOString();
    return dto;
  }
}
