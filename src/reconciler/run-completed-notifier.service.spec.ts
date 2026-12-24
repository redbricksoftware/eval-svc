import { EvalRunStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-status.enum';
import { RunCompletedNotifier } from './run-completed-notifier.service.js';
import { SSE_EVENT } from '../sse/sse-event-names.js';
import type { RunsService } from '../runs/runs.service.js';
import type { SseEventBus } from '../sse/sse-event-bus.js';

describe('RunCompletedNotifier', () => {
  it('publishes the RUN_COMPLETED frame with the run fields, mirroring eval-run-finalize.worker.ts', async () => {
    const getById = jest.fn().mockResolvedValue({
      id: 'run-2',
      status: EvalRunStatusENUM.COMPLETED,
      passedCells: 9,
      failedCells: 0,
      erroredCells: 1,
      totalCostUsd: 0.42,
    });
    const publish = jest.fn();
    const runsService = { getById } as unknown as RunsService;
    const sseEventBus = { publish } as unknown as SseEventBus;
    const notifier = new RunCompletedNotifier(runsService, sseEventBus);

    await notifier.emit('run-2');

    expect(getById).toHaveBeenCalledWith('run-2');
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith('run-2', {
      type: SSE_EVENT.RUN_COMPLETED,
      data: {
        runId: 'run-2',
        status: EvalRunStatusENUM.COMPLETED,
        passedCells: 9,
        failedCells: 0,
        erroredCells: 1,
        totalCostUsd: 0.42,
      },
    });
  });

  it('propagates a getById failure (caller isolates per-run, this does not swallow)', async () => {
    const getById = jest.fn().mockRejectedValue(new Error('read replica lag'));
    const publish = jest.fn();
    const runsService = { getById } as unknown as RunsService;
    const sseEventBus = { publish } as unknown as SseEventBus;
    const notifier = new RunCompletedNotifier(runsService, sseEventBus);

    await expect(notifier.emit('run-3')).rejects.toThrow('read replica lag');
    expect(publish).not.toHaveBeenCalled();
  });
});
