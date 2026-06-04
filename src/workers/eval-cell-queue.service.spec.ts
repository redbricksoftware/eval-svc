import type { Queue } from 'bullmq';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import {
  EvalCellQueueService,
  CELL_ADD_OPTIONS,
  FINALIZE_ADD_OPTIONS,
} from './eval-cell-queue.service.js';

function fakeQueue(): { add: jest.Mock } {
  return { add: jest.fn().mockResolvedValue(undefined) };
}

describe('EvalCellQueueService (H2 retention)', () => {
  it('enqueues cell jobs with removeOnComplete/removeOnFail retention', async () => {
    const anthropic = fakeQueue();
    const svc = new EvalCellQueueService(
      anthropic as unknown as Queue,
      undefined,
      undefined,
      undefined,
      undefined,
    );

    await svc.enqueueCell(
      { cellId: 'c1', runId: 'r1' },
      EvalProviderENUM.ANTHROPIC,
    );

    // eval-svc-17: enqueueCell now always passes a deterministic jobId to dedup
    // a reconciler re-enqueue against an already-queued original.
    expect(anthropic.add).toHaveBeenCalledWith(
      'process',
      { cellId: 'c1', runId: 'r1' },
      { ...CELL_ADD_OPTIONS, jobId: 'cell-c1' },
    );
    expect(CELL_ADD_OPTIONS.removeOnComplete).toEqual({
      age: 3600,
      count: 1000,
    });
    expect(CELL_ADD_OPTIONS.removeOnFail).toEqual({ age: 86400 });
  });

  it('enqueues finalize jobs with retention', async () => {
    const finalize = fakeQueue();
    const svc = new EvalCellQueueService(
      undefined,
      undefined,
      undefined,
      undefined,
      finalize as unknown as Queue,
    );

    await svc.enqueueRunFinalize({ runId: 'r1' });

    expect(finalize.add).toHaveBeenCalledWith(
      'finalize',
      { runId: 'r1' },
      {
        ...FINALIZE_ADD_OPTIONS,
        jobId: 'finalize-r1',
      },
    );
    expect(FINALIZE_ADD_OPTIONS.removeOnComplete).toEqual({
      age: 3600,
      count: 1000,
    });
    expect(FINALIZE_ADD_OPTIONS.removeOnFail).toEqual({ age: 86400 });
  });

  it('dedups finalize via a deterministic jobId (M2)', async () => {
    const finalize = fakeQueue();
    const svc = new EvalCellQueueService(
      undefined,
      undefined,
      undefined,
      undefined,
      finalize as unknown as Queue,
    );

    // Two concurrent cells enqueue finalize for the same run.
    await svc.enqueueRunFinalize({ runId: 'run-dedup' });
    await svc.enqueueRunFinalize({ runId: 'run-dedup' });

    // Both calls carry the SAME jobId; BullMQ ignores the second add() for an
    // existing jobId, so the run finalizes once.
    expect(finalize.add).toHaveBeenCalledTimes(2);
    const jobIds = finalize.add.mock.calls.map(
      (c: [unknown, unknown, { jobId: string }]) => c[2].jobId,
    );
    expect(jobIds).toEqual(['finalize-run-dedup', 'finalize-run-dedup']);
  });
});
