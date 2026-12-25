import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository, type EntityManager } from 'typeorm';
import { v7 as uuidv7, validate as uuidValidate } from 'uuid';
import { RunDTO } from '../dto/run.dto.js';
import { EvalRunKindENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalRunStatusENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { RunEntity } from './entities/run.entity.js';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity.js';
import { TestCasesService } from '../test-cases/test-cases.service.js';
import { EvalCellQueueService } from '../workers/eval-cell-queue.service.js';
import { DryRunCostGuard } from '../costCalculator/dry-run-cost-guard.js';
import {
  assertRunWithinCeiling,
  judgeFor,
} from '../costCalculator/estimate-run-cost.js';
import { withinQueueWait } from '../workers/queue-wait.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import { returningRows } from '../common/returning-rows.js';

export interface PageResult<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ListOpts {
  limit?: number;
  cursor?: string;
}

@Injectable()
export class RunsService {
  private readonly log = new Logger(RunsService.name);

  constructor(
    @InjectRepository(RunEntity)
    private readonly runs: Repository<RunEntity>,
    @InjectRepository(RunCellEntity)
    private readonly cells: Repository<RunCellEntity>,
    private readonly testCasesService: TestCasesService,
    private readonly queueService: EvalCellQueueService,
    private readonly costGuard: DryRunCostGuard,
    private readonly settings: EvalSettingsService,
  ) {}

  async createForTestCase(
    testCaseId: string,
    userId: string | null,
    kind: EvalRunKindENUM = EvalRunKindENUM.MANUAL,
  ): Promise<{ runId: string }> {
    const testCase = await this.testCasesService.findById(testCaseId);

    // Pre-flight cost ceiling: refuse the whole run before persisting anything
    // if any model's estimated cost exceeds EVAL_HARD_CEILING_MAX_USD. Throws
    // DryRunCostGuardError (mapped to 400 by the controller layer).
    const judge = await judgeFor(testCase, this.settings);
    await assertRunWithinCeiling(
      this.costGuard,
      testCase,
      testCase.models,
      judge,
    );

    const runId = uuidv7();
    const now = new Date();

    await this.runs.manager.transaction(async (em) => {
      const run = em.create(RunEntity, {
        id: runId,
        testCaseId,
        testCaseSnapshot: judge ? { ...testCase, judge } : testCase,
        kind,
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

      // Create one run_cell per model, then persist them in a SINGLE batched
      // save (runsservice-1-3). Collecting the entities and issuing one
      // em.save(cells[]) collapses N sequential INSERT round-trips into one —
      // behavior-identical (same rows, same fields), just fewer trips.
      const cells = testCase.models.map((model) =>
        em.create(RunCellEntity, {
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
        }),
      );
      await em.save(cells);
    });

    // Enqueue cell jobs after transaction — route each cell to its provider's
    // sub-queue so per-provider rate limiters apply (spec §10). The run is
    // committed, so it is accepted whatever the queue says: a refusal would be
    // answered with a second run, and so would no answer. LostCellRecovery
    // queues what is missing (eval-svc-007-02).
    const savedCells = await this.cells.find({ where: { runId } });
    await Promise.all(
      savedCells.map((cell) =>
        withinQueueWait(
          this.queueService.enqueueCell(
            { cellId: cell.id, runId, attempt: cell.attempt },
            cell.provider,
          ),
        ).catch((err: unknown) =>
          this.log.error(
            `cell ${cell.id} of run ${runId} is not queued yet, the periodic sweep will do it: ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        ),
      ),
    );

    return { runId };
  }

  async hasActiveRun(testCaseId: string): Promise<boolean> {
    const active = await this.runs.findOne({
      where: {
        testCaseId,
        status: In([EvalRunStatusENUM.PENDING, EvalRunStatusENUM.RUNNING]),
      },
      select: { id: true },
    });
    return active !== null;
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
      // runsservice-1-2: a TOTAL keyset ordering. createdAt alone is not unique
      // (two runs of the same test case can share a millisecond), so we tiebreak
      // on the unique, time-ordered uuidv7 id. Without this, a same-millisecond
      // sibling straddling a page boundary was silently dropped.
      .orderBy('r."createdAt"', 'DESC')
      .addOrderBy('r."id"', 'DESC')
      .take(limit + 1);

    if (opts.cursor) {
      // The cursor is opaque (see encodeCursor): base64 of a {createdAt, id}
      // pair. decodeCursor validates it (400 on garbage — L3) and returns both
      // halves so we can express a total tuple keyset.
      const { createdAt, id } = this.decodeCursor(opts.cursor);
      // Row-value keyset `(createdAt, id) < (cursorCreatedAt, cursorId)`, written
      // OR-expanded so pg infers each param's type from its column comparison
      // (:cursorCreatedAt → timestamptz, :cursorId → uuid) — the bare row-value
      // form has no column context for the params and would need explicit casts.
      qb.andWhere(
        '(r."createdAt" < :cursorCreatedAt OR (r."createdAt" = :cursorCreatedAt AND r."id" < :cursorId))',
        { cursorCreatedAt: createdAt, cursorId: id },
      );
    }

    const items = await qb.getMany();
    const hasMore = items.length > limit;
    const sliced = hasMore ? items.slice(0, limit) : items;
    const nextCursor = hasMore
      ? this.encodeCursor(sliced[sliced.length - 1])
      : null;

    return { items: sliced.map((r) => this.toDTO(r)), nextCursor };
  }

  /**
   * Encode an opaque pagination cursor from a run's keyset coordinates
   * (createdAt + id). base64 of a small JSON object; the exact shape is a
   * private detail — consumers treat the whole string as opaque and pass it
   * back verbatim.
   */
  private encodeCursor(run: RunEntity): string {
    const payload = { c: run.createdAt.toISOString(), i: run.id };
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  }

  /**
   * L3 + runsservice-1-2: decode + validate a pagination cursor. The cursor is
   * base64 of a `{ c: createdAt-ISO, i: run-id }` JSON pair (see encodeCursor).
   * Any malformed value — bad base64, non-JSON, an unparseable date, or a
   * non-UUID id — is rejected with a BadRequestException (400) rather than
   * reaching Postgres as a 500 (e.g. a non-UUID id → 22P02 on the uuid param).
   */
  private decodeCursor(cursor: string): { createdAt: string; id: string } {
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

    let parsed: unknown;
    try {
      parsed = JSON.parse(decoded);
    } catch {
      throw new BadRequestException('invalid pagination cursor');
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as { c?: unknown }).c !== 'string' ||
      typeof (parsed as { i?: unknown }).i !== 'string'
    ) {
      throw new BadRequestException('invalid pagination cursor');
    }
    const { c, i } = parsed as { c: string; i: string };
    if (Number.isNaN(Date.parse(c)) || !uuidValidate(i)) {
      throw new BadRequestException('invalid pagination cursor');
    }
    return { createdAt: c, id: i };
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

  /**
   * Reset the run back to RUNNING and zero-out all cumulative counters
   * (completed/passed/failed/errored) in preparation for a per-cell rerun.
   * totalCells is intentionally untouched — it describes the shape of the run
   * (number of cells), not a cumulative history count.
   * finalize() will rebuild the counters from run_cells aggregation, so the
   * incremental deltas applied by the worker before finalize runs are
   * harmless — they are overwritten atomically.
   *
   * @param manager the transaction that also resets the cell (eval-svc-006-01).
   */
  async resetForRerun(id: string, manager?: EntityManager): Promise<void> {
    const runs = manager ? manager.getRepository(RunEntity) : this.runs;
    await runs.update(id, {
      status: EvalRunStatusENUM.RUNNING,
      completedCells: 0,
      passedCells: 0,
      failedCells: 0,
      erroredCells: 0,
      completedAt: null,
    });
  }

  async finalize(id: string): Promise<void> {
    // Delegates to finalizeRuns — the single terminal-finalization source of
    // truth shared with the boot reconciler (StartupReconciler). Keeping ONE
    // implementation means the counter recompute (incl. totalCostUsd) and the
    // FAILED-vs-COMPLETED CASE can never drift between the normal batch-done
    // path and crash recovery.
    await this.finalizeRuns({ runId: id });
  }

  /**
   * THE terminal-finalization source of truth. Recomputes every run counter
   * (completed/passed/failed/errored) AND totalCostUsd from the run_cells
   * ground truth, then sets the terminal status via the BUG-005 CASE — FAILED
   * only when every terminal cell ERRORED, otherwise COMPLETED. Recomputing
   * from run_cells (rather than trusting incremental worker deltas) makes this
   * idempotent and safe for per-cell reruns, and recomputing totalCostUsd
   * discards any rerun-inflated cumulative cost.
   *
   * eval-svc-04-F3: the outer WHERE also requires that NO cell is still
   * PENDING/RUNNING — defense-in-depth so a finalize invoked out of order (a
   * worker ordering bug, a stray finalize job, or the boot reconciler racing a
   * re-enqueued cell) cannot prematurely flip a run terminal while in-flight
   * cells are silently dropped from the totals.
   *
   * Aggregation uses a `FROM (SELECT … GROUP BY "runId") agg` join on runId, so
   * the SAME statement serves both scopes:
   *   - `{ runId }`      — finalize exactly that run (normal batch-done path).
   *                        No status gate: the caller's batch-done gate owns
   *                        correctness; the NOT EXISTS guard is the safety net.
   *   - `{ allRunning }` — finalize EVERY run still in RUNNING whose cells are
   *                        all terminal (the boot reconciler's orphan sweep).
   *
   * @param manager run inside the caller's transaction when supplied (the
   *   reconciler's boot txn, so the cell-ERROR + run-finalize writes commit
   *   atomically); otherwise the default writer connection.
   * @returns the ids of the runs actually transitioned to a terminal status —
   *   the reconciler emits a RUN_COMPLETED SSE for each after its txn commits.
   */
  async finalizeRuns(
    scope: { runId: string } | { allRunning: true; olderThanMs?: number },
    manager?: EntityManager,
  ): Promise<string[]> {
    const runner = manager ?? this.runs;
    const single = 'runId' in scope;
    // Restrict the aggregate to the target run for finalize(), or to currently
    // RUNNING runs for the periodic reconciler (avoiding full-table historical scans).
    const aggWhere = single
      ? 'WHERE "runId" = $1'
      : `WHERE "runId" IN (SELECT id FROM runs WHERE status = '${EvalRunStatusENUM.RUNNING}'::eval_run_status_enum)`;
    // finalize() targets an explicit run id; the reconciler sweeps RUNNING runs.
    // RES-EVAL-3: the periodic sweep additionally age-gates on the last cell's
    // completedAt (agg."lastCellCompletedAt") — only touching a run whose cells
    // finished terminal-izing more than `olderThanMs` ago — so it can never race
    // a finalize job that is still plausibly in flight for a run that JUST
    // finished its last cell. A run with any non-terminal cell is already
    // excluded by the NOT EXISTS guard below regardless of the age gate.
    const params: unknown[] = [];
    let scopePredicate: string;
    if (single) {
      scopePredicate = 'r.id = $1';
      params.push(scope.runId);
    } else {
      scopePredicate = `r.status = '${EvalRunStatusENUM.RUNNING}'::eval_run_status_enum`;
      if (scope.olderThanMs !== undefined) {
        params.push(scope.olderThanMs);
        scopePredicate += ` AND agg."lastCellCompletedAt" < NOW() - ($${params.length}::bigint * INTERVAL '1 millisecond')`;
      }
    }

    const rows = returningRows<{ id: string }>(
      await runner.query(
        `UPDATE runs r
       SET
         "completedCells" = agg."completedCells",
         "passedCells"    = agg."passedCells",
         "failedCells"    = agg."failedCells",
         "erroredCells"   = agg."erroredCells",
         "totalCostUsd"   = agg."totalCostUsd",
         status = CASE
           WHEN agg."erroredCells" > 0 AND agg."erroredCells" = r."totalCells"
             THEN '${EvalRunStatusENUM.FAILED}'::eval_run_status_enum
           ELSE '${EvalRunStatusENUM.COMPLETED}'::eval_run_status_enum
         END,
         "completedAt" = NOW()
       FROM (
         SELECT
           "runId",
           COUNT(*)                                                              AS "completedCells",
           COUNT(*) FILTER (WHERE status = 'PASSED'::eval_run_cell_status_enum)  AS "passedCells",
           COUNT(*) FILTER (WHERE status = 'FAILED'::eval_run_cell_status_enum)  AS "failedCells",
           COUNT(*) FILTER (WHERE status = 'ERRORED'::eval_run_cell_status_enum) AS "erroredCells",
           COALESCE(SUM("costUsd"), 0)                                           AS "totalCostUsd",
           MAX("completedAt")                                                    AS "lastCellCompletedAt"
         FROM run_cells
         ${aggWhere}
         GROUP BY "runId"
       ) agg
       WHERE r.id = agg."runId"
         AND ${scopePredicate}
         AND NOT EXISTS (
           SELECT 1 FROM run_cells c
           WHERE c."runId" = r.id
             AND c.status IN ('PENDING'::eval_run_cell_status_enum, 'RUNNING'::eval_run_cell_status_enum)
         )
       RETURNING r.id`,
        params,
      ),
    );
    return rows.map((row) => row.id);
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
