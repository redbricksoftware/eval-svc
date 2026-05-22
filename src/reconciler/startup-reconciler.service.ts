import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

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
 * On every boot we:
 *   1. UPDATE every cell still in PENDING/RUNNING → ERRORED with
 *      errorCode=WORKER_LOST.
 *   2. UPDATE every run still in RUNNING whose cells are now all terminal
 *      → FAILED, with counters recomputed in the same statement.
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
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const cellRows: Array<{ id: string }> = await this.dataSource.query(`
      UPDATE run_cells
      SET status = 'ERRORED'::eval_run_cell_status_enum,
          "errorCode" = 'WORKER_LOST',
          "errorMessage" = 'eval-svc was restarted while this cell was being processed',
          "completedAt" = now()
      WHERE status IN ('PENDING','RUNNING')
      RETURNING id
    `);

    const runRows: Array<{ id: string }> = await this.dataSource.query(`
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

    if (cellRows.length === 0 && runRows.length === 0) {
      this.logger.log('Startup reconciler: no orphan rows');
      return;
    }
    this.logger.warn(
      `Startup reconciler: marked ${cellRows.length} orphan cells ERRORED + ${runRows.length} orphan runs FAILED`,
    );
  }
}
