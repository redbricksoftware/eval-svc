import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { NON_TERMINAL_CELL_STATUSES } from '../run-cells/cell-status.util.js';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity.js';
import { RunsService } from '../runs/runs.service.js';
import { EvalCellQueueService } from '../workers/eval-cell-queue.service.js';

/**
 * Recovers, while the service runs, cells that nothing works on any more: the
 * job used up its attempts while the database was away, or it was never queued
 * because Redis was (eval-svc-012-05, eval-svc-007-02). The state of the job
 * tells them from cells that wait or are worked on; the row alone cannot.
 */
@Injectable()
export class LostCellRecovery {
  private readonly logger = new Logger(LostCellRecovery.name);

  constructor(
    @InjectRepository(RunCellEntity)
    private readonly cells: Repository<RunCellEntity>,
    private readonly queueService: EvalCellQueueService,
    private readonly runsService: RunsService,
  ) {}

  /** Returns the runs that ended with a cell it had to give up. */
  async recover(): Promise<string[]> {
    const open = await this.cells.find({
      select: {
        id: true,
        runId: true,
        provider: true,
        attempt: true,
        status: true,
      },
      where: { status: In([...NON_TERMINAL_CELL_STATUSES]) },
    });

    let requeued = 0;
    let ended = 0;
    const touchedRunIds = new Set<string>();
    const finalizedRunIds: string[] = [];
    for (const cell of open) {
      try {
        const job = {
          cellId: cell.id,
          runId: cell.runId,
          attempt: cell.attempt,
        };
        // Nothing was paid for a PENDING cell yet, so it simply runs.
        if (cell.status === EvalRunCellStatusENUM.PENDING) {
          if (await this.queueService.requeueCell(job, cell.provider)) {
            requeued++;
          }
          continue;
        }
        if (await this.queueService.hasLiveCellJob(job, cell.provider)) {
          continue;
        }
        // It may have ended, or been rerun, since the read above.
        const { affected } = await this.cells.update(
          {
            id: cell.id,
            attempt: cell.attempt,
            status: EvalRunCellStatusENUM.RUNNING,
          },
          {
            status: EvalRunCellStatusENUM.ERRORED,
            errorCode: 'WORKER_LOST',
            errorMessage:
              'the job of this cell failed or was lost while the cell was being processed',
            completedAt: new Date(),
          },
        );
        if (!affected) continue;
        ended++;
        touchedRunIds.add(cell.runId);
      } catch (err) {
        this.logger.error(
          `could not recover cell ${cell.id} of run ${cell.runId}, the next sweep tries again: ${
            err instanceof Error ? err.message : String(err)
          }`,
          err instanceof Error ? err.stack : undefined,
        );
      }
    }
    for (const runId of touchedRunIds) {
      try {
        finalizedRunIds.push(
          ...(await this.runsService.finalizeRuns({ runId })),
        );
      } catch (err) {
        this.logger.error(
          `could not finalize recovered run ${runId}, the next sweep tries again: ${
            err instanceof Error ? err.message : String(err)
          }`,
          err instanceof Error ? err.stack : undefined,
        );
      }
    }
    if (requeued > 0 || ended > 0) {
      this.logger.warn(
        `cells without a live job: ${requeued} PENDING ones queued again, ${ended} RUNNING ones ended as WORKER_LOST`,
      );
    }
    return finalizedRunIds;
  }
}
