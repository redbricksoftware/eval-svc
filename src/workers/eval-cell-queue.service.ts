import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

export const EVAL_CELL_QUEUE = 'eval:cell';
export const EVAL_RUN_FINALIZE_QUEUE = 'eval:run-finalize';

export interface CellJobPayload {
  cellId: string;
  runId: string;
}

export interface RunFinalizePayload {
  runId: string;
}

/**
 * Enqueues eval:cell and eval:run-finalize jobs via BullMQ.
 * When no queue is injected (e.g. in unit tests), falls back to no-op.
 */
@Injectable()
export class EvalCellQueueService {
  private readonly log = new Logger(EvalCellQueueService.name);

  constructor(
    @Optional()
    @InjectQueue(EVAL_CELL_QUEUE)
    private readonly cellQueue?: Queue<CellJobPayload>,
    @Optional()
    @InjectQueue(EVAL_RUN_FINALIZE_QUEUE)
    private readonly finalizeQueue?: Queue<RunFinalizePayload>,
  ) {}

  async enqueueCell(payload: CellJobPayload): Promise<void> {
    this.log.log('Enqueuing eval:cell job', {
      cellId: payload.cellId,
      runId: payload.runId,
    });
    if (this.cellQueue) {
      await this.cellQueue.add('process', payload, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
      });
    }
  }

  async enqueueRunFinalize(payload: RunFinalizePayload): Promise<void> {
    this.log.log('Enqueuing eval:run-finalize job', { runId: payload.runId });
    if (this.finalizeQueue) {
      await this.finalizeQueue.add('finalize', payload);
    }
  }
}
