import { Injectable, Logger } from '@nestjs/common';

export interface CellJobPayload {
  cellId: string;
  runId: string;
}

/**
 * Enqueues eval:cell jobs. In v1 this uses an in-process job queue backed
 * by BullMQ. Extracted as a service so the RunsService can be tested
 * independently by mocking this class.
 */
@Injectable()
export class EvalCellQueueService {
  private readonly log = new Logger(EvalCellQueueService.name);
  private readonly pendingJobs: CellJobPayload[] = [];

  async enqueueCell(payload: CellJobPayload): Promise<void> {
    this.log.log('Enqueuing eval:cell job', { cellId: payload.cellId, runId: payload.runId });
    this.pendingJobs.push(payload);
  }

  /** For testing — drain pending jobs. */
  drainPending(): CellJobPayload[] {
    return this.pendingJobs.splice(0);
  }
}
