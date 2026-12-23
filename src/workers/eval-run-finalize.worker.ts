import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { RunsService } from '../runs/runs.service.js';
import { SseEventBus } from '../sse/sse-event-bus.js';
import { SSE_EVENT } from '../sse/sse-event-names.js';
import {
  EVAL_RUN_FINALIZE_QUEUE,
  RunFinalizePayload,
} from './eval-cell-queue.service.js';
import { closeWorker } from '../shared/close-worker.js';
import { createSampledErrorLogger } from '../shared/queue-error-logger.js';

// Finalize worker is intentionally single-threaded (spec §10/§15): one
// finalize job must run at a time to avoid double-COMPLETED races.
@Processor(EVAL_RUN_FINALIZE_QUEUE, { concurrency: 1 })
@Injectable()
export class EvalRunFinalizeWorker
  extends WorkerHost
  implements OnModuleDestroy
{
  private readonly log = new Logger(EvalRunFinalizeWorker.name);

  // RES-EVAL-1: see the matching field in EvalCellWorkerBase for the full
  // rationale — an unlistened 'error' event on this worker's underlying
  // BullMQ Worker throws and kills the whole process on any Redis blip.
  private readonly logWorkerError = createSampledErrorLogger(
    EvalRunFinalizeWorker.name,
    this.log,
  );

  @OnWorkerEvent('error')
  onWorkerError(err: Error): void {
    this.logWorkerError(err);
  }

  constructor(
    private readonly runsService: RunsService,
    private readonly sseEventBus: SseEventBus,
  ) {
    super();
  }

  // H3: close the BullMQ worker on module destroy (defense-in-depth alongside
  // BullExplorer's onApplicationShutdown, now active via H1's shutdown hooks).
  async onModuleDestroy(): Promise<void> {
    await closeWorker(this);
  }

  async process(job: Job<RunFinalizePayload>): Promise<void> {
    const { runId } = job.data;
    this.log.log('Finalizing run', { runId });

    await this.runsService.finalize(runId);

    const run = await this.runsService.getById(runId);
    const status = run.status;

    this.sseEventBus.publish(runId, {
      type: SSE_EVENT.RUN_COMPLETED,
      data: {
        runId,
        status,
        passedCells: run.passedCells,
        failedCells: run.failedCells,
        erroredCells: run.erroredCells,
        totalCostUsd: run.totalCostUsd,
      },
    });
  }
}
