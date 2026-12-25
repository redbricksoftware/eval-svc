import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { BullRegistrar } from '@nestjs/bullmq';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalCellQueueService } from '../workers/eval-cell-queue.service.js';
import { RunsService } from '../runs/runs.service.js';
import { RunCompletedNotifier } from './run-completed-notifier.service.js';
import { returningRows } from '../common/returning-rows.js';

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
 *   - A PENDING cell never started. If its BullMQ job is not still queued (a clean
 *     restart doesn't drop queued jobs) we RE-ENQUEUE it. The cell stays PENDING.
 *   - A run is finalized (to COMPLETED/FAILED per the same CASE finalize() uses)
 *     only when every child cell is now terminal. A run with re-enqueued PENDING
 *     cells stays RUNNING and finalizes normally when those cells complete.
 *
 * The cell-ERROR + run-finalize writes run in ONE transaction so a crash between
 * them can't leave a run RUNNING with all-terminal cells (or vice-versa).
 * Re-enqueue AND the RUN_COMPLETED SSE emit happen AFTER commit so we never
 * enqueue work for — or announce completion of — a row the transaction rolled
 * back.
 *
 * startuprecon-1-2: run finalization reuses RunsService.finalizeRuns — the SAME
 * source of truth finalize() uses — so the counter recompute (incl. the
 * totalCostUsd = SUM(costUsd) ground-truth recompute) and the FAILED-vs-COMPLETED
 * CASE can never drift from the normal batch-done path, and each finalized run
 * emits the same RUN_COMPLETED SSE the finalize worker publishes.
 *
 * startuprecon-1-3: the whole recovery is best-effort. A transient DB/Redis
 * failure is logged and swallowed so the service still boots (the periodic sweep
 * retries; the deterministic per-cell jobId keeps a partial re-enqueue
 * idempotent); the enqueue and SSE loops isolate each item so one bad row can't
 * starve the rest.
 *
 * The workers start only when it is done, whatever came of it, so a RUNNING cell
 * it finds is never one they work on (eval-svc-005-01). EvalQueueModule turns
 * off their own start.
 */
let deferBootstrapToPostListen = false;

/**
 * Defers StartupReconciler execution from Nest's `onApplicationBootstrap()`
 * hook until `start()` is invoked explicitly after `app.listen()` succeeds.
 * Prevents a second instance that will fail with EADDRINUSE from marking an
 * already-running replica's in-flight RUNNING cells as WORKER_LOST.
 */
export function setDeferStartupReconciler(defer: boolean): void {
  deferBootstrapToPostListen = defer;
}

@Injectable()
export class StartupReconciler implements OnApplicationBootstrap {
  private readonly logger = new Logger(StartupReconciler.name);
  private started = false;

  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly queueService: EvalCellQueueService,
    private readonly runsService: RunsService,
    private readonly notifier: RunCompletedNotifier,
    private readonly bullRegistrar: BullRegistrar,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (deferBootstrapToPostListen) return;
    await this.start();
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.recover();
    this.bullRegistrar.register();
  }

  /** Never rejects. */
  async recover(): Promise<void> {
    // startuprecon-1-3: recovery is best-effort. A transient DB/Redis failure
    // here must NOT reject the bootstrap hook (NestJS would abort app.init()
    // and the service would refuse to boot). Log and continue — the periodic
    // sweep retries, and the deterministic jobId keeps a partial re-enqueue idempotent.
    try {
      const { erroredCells, pendingCells, finalizedRunIds } =
        await this.dataSource.transaction(async (manager) => {
          // Capture PENDING cells to re-enqueue. Read them inside the txn so
          // they can't be mutated by a racing worker between the read and
          // commit; the actual enqueue happens after commit.
          const pendingCells: PendingCellRow[] = await manager.query(`
            SELECT id, "runId", provider, attempt
            FROM run_cells
            WHERE status = 'PENDING'
          `);

          // Only ERROR genuinely-RUNNING cells — their worker was suspended
          // mid-invoke and will never write back. returningRows unwraps
          // TypeORM's `[rows, affectedCount]` UPDATE…RETURNING tuple so the
          // count below is the real number of cells, not the tuple length (2).
          const erroredRows = returningRows<{ id: string }>(
            await manager.query(`
              UPDATE run_cells
              SET status = 'ERRORED'::eval_run_cell_status_enum,
                  "errorCode" = 'WORKER_LOST',
                  "errorMessage" = 'eval-svc was restarted while this cell was being processed',
                  "completedAt" = now()
              WHERE status = 'RUNNING'
              RETURNING id
            `),
          );

          // Finalize every RUNNING run whose cells are now ALL terminal (runs
          // with re-enqueued PENDING cells are left untouched by the NOT EXISTS
          // guard). Shares finalize()'s recompute + CASE via RunsService, run
          // against THIS txn's manager so it commits atomically with the
          // cell-ERROR write above.
          const finalizedRunIds = await this.runsService.finalizeRuns(
            { allRunning: true },
            manager,
          );

          return {
            erroredCells: erroredRows.length,
            pendingCells,
            finalizedRunIds,
          };
        });

      // Re-enqueue PENDING cells after the txn commits so the cell rows are
      // consistent and we never enqueue against a rolled-back row. Isolate each
      // enqueue (startuprecon-1-3) so one bad cell can't skip the rest.
      let requeued = 0;
      for (const cell of pendingCells) {
        try {
          const queued = await this.queueService.requeueCell(
            { cellId: cell.id, runId: cell.runId, attempt: cell.attempt },
            cell.provider,
          );
          if (queued) requeued++;
        } catch (err) {
          this.logger.error(
            `Startup reconciler: failed to re-enqueue PENDING cell ${cell.id} (run ${cell.runId}); ` +
              `it stays PENDING and the periodic sweep will retry: ${this.describeError(err)}`,
            err instanceof Error ? err.stack : undefined,
          );
        }
      }

      // Emit a RUN_COMPLETED SSE for each run this reconciler finalized — same
      // frame the finalize worker publishes (startuprecon-1-2), so a browser
      // subscribed at boot sees the terminal transition instead of a heartbeat.
      // Post-commit + per-run isolated for the same reasons as the enqueue loop.
      for (const runId of finalizedRunIds) {
        try {
          await this.notifier.emit(runId);
        } catch (err) {
          this.logger.error(
            `Startup reconciler: failed to emit RUN_COMPLETED for finalized run ${runId} ` +
              `(the run IS finalized in the DB; only the live SSE frame was lost): ${this.describeError(err)}`,
            err instanceof Error ? err.stack : undefined,
          );
        }
      }

      if (
        erroredCells === 0 &&
        requeued === 0 &&
        finalizedRunIds.length === 0
      ) {
        this.logger.log('Startup reconciler: no orphan rows');
        return;
      }
      this.logger.warn(
        `Startup reconciler: ERRORED ${erroredCells} mid-flight cells, ` +
          `re-enqueued ${requeued} PENDING cells, ` +
          `finalized ${finalizedRunIds.length} runs left with no non-terminal cells (FAILED iff all-ERRORED, else COMPLETED)`,
      );
    } catch (err) {
      // best-effort: never reject the bootstrap hook (would abort app.init()).
      this.logger.error(
        `Startup reconciler failed; continuing boot (best-effort recovery — the ` +
          `periodic sweep retries, and the deterministic jobId keeps a partial ` +
          `re-enqueue idempotent): ${this.describeError(err)}`,
        err instanceof Error ? err.stack : undefined,
      );
    }
  }

  private describeError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }
}
