import { Injectable } from '@nestjs/common';
import { RunsService } from '../runs/runs.service.js';
import { SseEventBus } from '../sse/sse-event-bus.js';
import { SSE_EVENT } from '../sse/sse-event-names.js';

/**
 * RES-EVAL-3: publishes the terminal RUN_COMPLETED SSE frame for a run that
 * was finalized OUTSIDE the normal eval-run-finalize worker path — i.e. by a
 * reconciler rather than the live finalize job. Extracted out of
 * StartupReconciler (which owned this exclusively pre-RES-EVAL-3) so
 * PeriodicReconciler can emit the identical frame shape without
 * re-implementing it — StartupReconciler.emitRunCompleted and any future
 * reconciler both delegate here instead of hand-rolling the SSE payload.
 *
 * Mirrors eval-run-finalize.worker.ts's own RUN_COMPLETED emit exactly (same
 * event name + payload shape) so any client subscribed at the time converges
 * on the terminal state regardless of which path finalized the run.
 */
@Injectable()
export class RunCompletedNotifier {
  constructor(
    private readonly runsService: RunsService,
    private readonly sseEventBus: SseEventBus,
  ) {}

  async emit(runId: string): Promise<void> {
    const run = await this.runsService.getById(runId);
    this.sseEventBus.publish(runId, {
      type: SSE_EVENT.RUN_COMPLETED,
      data: {
        runId,
        status: run.status,
        passedCells: run.passedCells,
        failedCells: run.failedCells,
        erroredCells: run.erroredCells,
        totalCostUsd: run.totalCostUsd,
      },
    });
  }
}
