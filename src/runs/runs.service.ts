import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { RunDTO } from '@kineticflux/shared-dto/dist/eval/run.dto';
import { EvalRunKindENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-kind.enum';
import { EvalRunStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-status.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-cell-status.enum';
import { RunEntity } from './entities/run.entity';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity';
import { TestCasesService } from '../test-cases/test-cases.service';
import { EvalCellQueueService } from '../workers/eval-cell-queue.service';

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
  ) {}

  async createForTestCase(
    testCaseId: string,
    userId: string | null,
  ): Promise<{ runId: string }> {
    const testCase = await this.testCasesService.findById(testCaseId);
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
      // cursor is a base64-encoded createdAt ISO string
      const cursorDate = Buffer.from(opts.cursor, 'base64').toString('utf8');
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

  async getLatestForTestCase(testCaseId: string): Promise<RunDTO | null> {
    const run = await this.runs.findOne({
      where: { testCaseId },
      order: { createdAt: 'DESC' },
    });
    if (!run) return null;
    return this.toDTO(run);
  }

  async markRunning(id: string): Promise<void> {
    await this.runs.update(id, {
      status: EvalRunStatusENUM.RUNNING,
      startedAt: new Date(),
    });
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
    // Single atomic statement: no findOne + update race even if two finalize jobs
    // somehow fire concurrently (M2 fix). The CASE expression mirrors the previous
    // two-step logic: all cells errored → FAILED, otherwise → COMPLETED.
    // The WHERE id = $1 guard makes this a safe no-op if the run doesn't exist.
    await this.runs.query(
      `UPDATE runs
       SET status = CASE
         WHEN "erroredCells" > 0 AND "erroredCells" = "totalCells" THEN $2::eval_run_status_enum
         ELSE $3::eval_run_status_enum
       END,
       "completedAt" = NOW()
       WHERE id = $1`,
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
