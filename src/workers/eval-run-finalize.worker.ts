import { Injectable, Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { RunsService } from '../runs/runs.service';
import { SseEventBus } from '../sse/sse-event-bus';
import { EVAL_RUN_FINALIZE_QUEUE, RunFinalizePayload } from './eval-cell-queue.service';
import { EvalRunStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-status.enum';

@Processor(EVAL_RUN_FINALIZE_QUEUE)
@Injectable()
export class EvalRunFinalizeWorker extends WorkerHost {
  private readonly log = new Logger(EvalRunFinalizeWorker.name);

  constructor(
    private readonly runsService: RunsService,
    private readonly sseEventBus: SseEventBus,
  ) {
    super();
  }

  async process(job: Job<RunFinalizePayload>): Promise<void> {
    const { runId } = job.data;
    this.log.log('Finalizing run', { runId });

    await this.runsService.finalize(runId);

    const run = await this.runsService.getById(runId);
    const status = run.status as EvalRunStatusENUM;

    this.sseEventBus.publish(runId, {
      type: 'run.completed',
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
