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

    expect(anthropic.add).toHaveBeenCalledWith(
      'process',
      { cellId: 'c1', runId: 'r1' },
      CELL_ADD_OPTIONS,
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
      FINALIZE_ADD_OPTIONS,
    );
    expect(FINALIZE_ADD_OPTIONS.removeOnComplete).toEqual({
      age: 3600,
      count: 1000,
    });
    expect(FINALIZE_ADD_OPTIONS.removeOnFail).toEqual({ age: 86400 });
  });
});
