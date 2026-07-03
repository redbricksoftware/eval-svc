import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { EvalCellQueueService } from '../workers/eval-cell-queue.service.js';

interface PendingCellRow {
  id: string;
  runId: string;
  provider: EvalProviderENUM;
  /** Current attempt counter — passed to enqueueCell so the BullMQ jobId is
   * attempt-scoped and does not collide with a retained completed job from a
   * prior run of this cell (H1 rerun-dedup fix). */
  attempt: number;
}

/**
 * Boot-time reconciler for orphan rows left behind when eval-svc was killed
 * mid-job (a code restart, a crash, a Docker stop). When that happens the
 * cell worker is suspended mid-`await driver.invoke(...)` and never writes
 * the cell's terminal status back to Postgres. The cell row stays RUNNING
 * forever, the parent run never finalizes, and the UI shows a permanently
 * stuck "Running" badge with no Re-run affordance.
 *
 * BullMQ marks the stalled jobs as `failed` after retry exhaustion (we saw
 * "job stalled more than allowable limit" in the failed queue post-restart),
 * but the cell/run rows in Postgres remain inconsistent because the worker's
 * try/catch never executed.
 *
 * M3 — recover, don't force-fail:
 *   - A RUNNING cell was genuinely mid-flight when the process died; its job is
 *     gone, so ERROR it (errorCode=WORKER_LOST).
 *   - A PENDING cell never started. Its BullMQ job may still be queued (a clean
 *     restart doesn't drop queued jobs), but we can't tell — so we RE-ENQUEUE it
 *     to guarantee it runs. The cell stays PENDING; the markCellTerminal status
 *     gate (M2) makes a duplicate job a no-op if the original job also fires.
 *   - A run is only force-FAILED when every child cell is now terminal (i.e. it
 *     had only RUNNING cells, all just ERRORED). A run with re-enqueued PENDING
 *     cells stays RUNNING and finalizes normally when those cells complete.
 *
 * The cell-ERROR + run-FAIL writes run in ONE transaction so a crash between
 * them can't leave a run RUNNING with all-terminal cells (or vice-versa).
 * Re-enqueue happens AFTER commit so we never enqueue work for a row the
 * transaction rolled back.
 *
 * The reconciler runs BEFORE workers process new jobs (OnApplicationBootstrap
 * fires before BullMQ registers worker handlers — fires once per process).
 */
@Injectable()
export class StartupReconciler implements OnApplicationBootstrap {
  private readonly logger = new Logger(StartupReconciler.name);

  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly queueService: EvalCellQueueService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const { erroredCells, requeuedCells, finalizedRuns } =
      await this.dataSource.transaction(async (manager) => {
        // Capture PENDING cells to re-enqueue. Read them inside the txn so they
        // can't be mutated by a racing worker between the read and commit; the
        // actual enqueue happens after commit.
        const pendingCells: PendingCellRow[] = await manager.query(`
          SELECT id, "runId", provider, attempt
          FROM run_cells
          WHERE status = 'PENDING'
        `);

        // Only ERROR genuinely-RUNNING cells — their worker was suspended
        // mid-invoke and will never write back.
        const erroredRows: Array<{ id: string }> = await manager.query(`
          UPDATE run_cells
          SET status = 'ERRORED'::eval_run_cell_status_enum,
              "errorCode" = 'WORKER_LOST',
              "errorMessage" = 'eval-svc was restarted while this cell was being processed',
              "completedAt" = now()
          WHERE status = 'RUNNING'
          RETURNING id
        `);

        // Finalize only runs whose cells are now ALL terminal (the NOT EXISTS
        // guard leaves runs with re-enqueued PENDING cells untouched). Status
        // is FAILED vs COMPLETED per finalize()'s own contract (BUG-005) —
        // NOT force-FAILed regardless of how many cells actually passed.
        const finalizedRunRows = await this.failTerminalRuns(manager);

        return {
          erroredCells: erroredRows.length,
          requeuedCells: pendingCells,
          finalizedRuns: finalizedRunRows.length,
        };
      });

    // Re-enqueue PENDING cells after the txn commits so the cell rows are
    // consistent and we never enqueue against a rolled-back row.
    for (const cell of requeuedCells) {
      await this.queueService.enqueueCell(
        { cellId: cell.id, runId: cell.runId, attempt: cell.attempt },
        cell.provider,
      );
    }

    if (
      erroredCells === 0 &&
      requeuedCells.length === 0 &&
      finalizedRuns === 0
    ) {
      this.logger.log('Startup reconciler: no orphan rows');
      return;
    }
    this.logger.warn(
      `Startup reconciler: ERRORED ${erroredCells} mid-flight cells, ` +
        `re-enqueued ${requeuedCells.length} PENDING cells, ` +
        `finalized ${finalizedRuns} runs left with no non-terminal cells (FAILED iff all-ERRORED, else COMPLETED)`,
    );
  }

  /**
   * Recompute counters + terminal status for every RUNNING run whose cells are
   * all terminal, from run_cells in the same statement. Runs with any
   * PENDING/RUNNING cell (e.g. those we just re-enqueued) are left alone.
   *
   * EVALSVC-BUG-005: this used to force every matching run to FAILED
   * unconditionally. finalize() (runs.service.ts) defines the real
   * terminal-status contract — FAILED only when erroredCells === totalCells,
   * otherwise COMPLETED — so a crash leaving e.g. 9 PASSED + 1 ERRORED (the
   * one RUNNING cell whose worker was suspended mid-invoke) was mislabeled
   * FAILED despite 9/10 cells passing. Mirrors finalize()'s CASE here so
   * crash-recovered runs report the same status finalize() would have given
   * them.
   *
   * Aggregates via a plain (non-LATERAL) CTE joined on runId — Postgres
   * rejects `FROM LATERAL (...)` correlated to the UPDATE's own target table
   * ("invalid reference to FROM-clause entry for table r"; LATERAL
   * correlation only works among FROM-clause items, and the target of an
   * UPDATE is not itself a FROM-clause item). The CTE join is an INNER JOIN
   * on "runId" — safe under this schema's invariant that every run has
   * totalCells >= 1 (CreateTestCaseDTO.models is @ArrayMinSize(1)) and thus
   * at least one run_cells row, so every RUNNING run reaching this WHERE
   * clause has a matching aggregate row.
   */
  private failTerminalRuns(
    manager: EntityManager,
  ): Promise<Array<{ id: string }>> {
    return manager.query(`
      WITH agg AS (
        SELECT
          "runId",
          COUNT(*) FILTER (WHERE status = 'ERRORED'::eval_run_cell_status_enum) AS "erroredCells",
          COUNT(*) FILTER (WHERE status = 'FAILED'::eval_run_cell_status_enum)  AS "failedCells",
          COUNT(*) FILTER (WHERE status = 'PASSED'::eval_run_cell_status_enum)  AS "passedCells"
        FROM run_cells
        GROUP BY "runId"
      )
      UPDATE runs r
      SET
        "completedAt" = now(),
        "completedCells" = "totalCells",
        "erroredCells" = agg."erroredCells",
        "failedCells" = agg."failedCells",
        "passedCells" = agg."passedCells",
        status = CASE
          WHEN agg."erroredCells" > 0 AND agg."erroredCells" = r."totalCells" THEN 'FAILED'::eval_run_status_enum
          ELSE 'COMPLETED'::eval_run_status_enum
        END
      FROM agg
      WHERE r.id = agg."runId"
        AND r.status = 'RUNNING'
        AND NOT EXISTS (
          SELECT 1 FROM run_cells c
          WHERE c."runId" = r.id AND c.status IN ('PENDING','RUNNING')
        )
      RETURNING r.id
    `);
  }
}
