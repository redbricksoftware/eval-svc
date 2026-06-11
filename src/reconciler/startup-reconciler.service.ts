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
    const { erroredCells, requeuedCells, failedRuns } =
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

        // Force-FAIL only runs whose cells are now ALL terminal (the NOT EXISTS
        // guard leaves runs with re-enqueued PENDING cells untouched).
        const failedRunRows = await this.failTerminalRuns(manager);

        return {
          erroredCells: erroredRows.length,
          requeuedCells: pendingCells,
          failedRuns: failedRunRows.length,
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

    if (erroredCells === 0 && requeuedCells.length === 0 && failedRuns === 0) {
      this.logger.log('Startup reconciler: no orphan rows');
      return;
    }
    this.logger.warn(
      `Startup reconciler: ERRORED ${erroredCells} mid-flight cells, ` +
        `re-enqueued ${requeuedCells.length} PENDING cells, ` +
        `FAILED ${failedRuns} runs with no recoverable work`,
    );
  }

  /**
   * Mark every RUNNING run FAILED whose cells are all terminal, recomputing the
   * counters from run_cells in the same statement. Runs with any PENDING/RUNNING
   * cell (e.g. those we just re-enqueued) are left alone.
   */
  private failTerminalRuns(
    manager: EntityManager,
  ): Promise<Array<{ id: string }>> {
    return manager.query(`
      UPDATE runs r
      SET status = 'FAILED'::eval_run_status_enum,
          "completedAt" = now(),
          "completedCells" = "totalCells",
          "erroredCells" = (
            SELECT COUNT(*) FROM run_cells c
            WHERE c."runId" = r.id AND c.status = 'ERRORED'
          ),
          "failedCells" = (
            SELECT COUNT(*) FROM run_cells c
            WHERE c."runId" = r.id AND c.status = 'FAILED'
          ),
          "passedCells" = (
            SELECT COUNT(*) FROM run_cells c
            WHERE c."runId" = r.id AND c.status = 'PASSED'
          )
      WHERE r.status = 'RUNNING'
        AND NOT EXISTS (
          SELECT 1 FROM run_cells c
          WHERE c."runId" = r.id AND c.status IN ('PENDING','RUNNING')
        )
      RETURNING id
    `);
  }
}
