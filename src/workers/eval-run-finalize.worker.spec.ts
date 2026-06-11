import type { Job } from 'bullmq';
import { EvalRunFinalizeWorker } from './eval-run-finalize.worker.js';
import type { RunsService } from '../runs/runs.service.js';
import type { SseEventBus } from '../sse/sse-event-bus.js';
import { SSE_EVENT } from '../sse/sse-event-names.js';
import { EvalRunStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-status.enum';
import type { RunFinalizePayload } from './eval-cell-queue.service.js';

/**
 * Builds a minimal EvalRunFinalizeWorker with mock collaborators.
 * Returns the worker and its mocks so each test can assert on them.
 */
function makeWorker(opts: {
  finalizeImpl?: () => Promise<void>;
  runStatus?: EvalRunStatusENUM;
}) {
  const runId = 'run-finalize-test';

  const runsService = {
    finalize: jest.fn().mockImplementation(
      opts.finalizeImpl ?? (() => Promise.resolve()),
    ) as jest.Mock<Promise<void>>,
    getById: jest.fn().mockResolvedValue({
      id: runId,
      status: opts.runStatus ?? EvalRunStatusENUM.COMPLETED,
      passedCells: 3,
      failedCells: 1,
      erroredCells: 0,
      totalCostUsd: 0.05,
    }),
  } as unknown as RunsService;

  const sseEventBus = {
    publish: jest.fn() as jest.Mock<void>,
  } as unknown as SseEventBus;

  const worker = new EvalRunFinalizeWorker(runsService, sseEventBus);

  return { worker, runsService, sseEventBus, runId };
}

describe('EvalRunFinalizeWorker', () => {
  // H3: the finalize worker's BullMQ/Redis connection must be drained on
  // teardown. WorkerHost.worker is wired by BullExplorer at runtime; in a unit
  // test we stub the getter and assert close() is invoked on onModuleDestroy.
  describe('onModuleDestroy (H3)', () => {
    it('closes the underlying BullMQ worker', async () => {
      const worker = new EvalRunFinalizeWorker(
        {} as unknown as RunsService,
        {} as unknown as SseEventBus,
      );
      const close = jest.fn().mockResolvedValue(undefined);
      Object.defineProperty(worker, 'worker', {
        get: () => ({ close }),
        configurable: true,
      });

      await worker.onModuleDestroy();

      expect(close).toHaveBeenCalledTimes(1);
    });
  });

  // eval-svc-06-F2: the core process() logic had zero coverage — only
  // onModuleDestroy was tested. Add unit tests that verify:
  //   1. finalize() is awaited before getById().
  //   2. sseEventBus.publish is called once with RUN_COMPLETED + correct counters.
  //   3. Errors from finalize() propagate (so BullMQ retries are triggered).
  describe('process() (eval-svc-06-F2)', () => {
    it('calls finalize() then getById(), then publishes RUN_COMPLETED with run counters', async () => {
      const { worker, runsService, sseEventBus, runId } = makeWorker({
        runStatus: EvalRunStatusENUM.COMPLETED,
      });

      // Track call order to verify finalize happens before getById.
      const callOrder: string[] = [];
      (runsService.finalize as jest.Mock).mockImplementationOnce(async () => {
        callOrder.push('finalize');
      });
      (runsService.getById as jest.Mock).mockImplementationOnce(async () => {
        callOrder.push('getById');
        return {
          id: runId,
          status: EvalRunStatusENUM.COMPLETED,
          passedCells: 3,
          failedCells: 1,
          erroredCells: 0,
          totalCostUsd: 0.05,
        };
      });

      const job = { data: { runId } } as Job<RunFinalizePayload>;
      await worker.process(job);

      // finalize() must be awaited before getById() so counters are fresh.
      expect(callOrder).toEqual(['finalize', 'getById']);

      // sseEventBus.publish fires exactly once with RUN_COMPLETED and the run's
      // counters from the post-finalize getById() read.
      expect(sseEventBus.publish).toHaveBeenCalledTimes(1);
      const [publishedRunId, publishedEvent] = (
        sseEventBus.publish as jest.Mock
      ).mock.calls[0] as [string, { type: string; data: Record<string, unknown> }];
      expect(publishedRunId).toBe(runId);
      expect(publishedEvent.type).toBe(SSE_EVENT.RUN_COMPLETED);
      expect(publishedEvent.data).toMatchObject({
        runId,
        status: EvalRunStatusENUM.COMPLETED,
        passedCells: 3,
        failedCells: 1,
        erroredCells: 0,
        totalCostUsd: 0.05,
      });
    });

    it('publishes RUN_COMPLETED with FAILED status when all cells errored', async () => {
      const { worker, sseEventBus, runId } = makeWorker({
        runStatus: EvalRunStatusENUM.FAILED,
      });
      (
        (worker as unknown as { runsService: RunsService })
          .runsService as unknown as { getById: jest.Mock }
      ).getById.mockResolvedValueOnce({
        id: runId,
        status: EvalRunStatusENUM.FAILED,
        passedCells: 0,
        failedCells: 0,
        erroredCells: 2,
        totalCostUsd: 0,
      });

      const job = { data: { runId } } as Job<RunFinalizePayload>;
      await worker.process(job);

      const publishedEvent = (sseEventBus.publish as jest.Mock).mock
        .calls[0][1] as { type: string; data: { status: string } };
      expect(publishedEvent.type).toBe(SSE_EVENT.RUN_COMPLETED);
      expect(publishedEvent.data.status).toBe(EvalRunStatusENUM.FAILED);
    });

    it('propagates errors from finalize() so BullMQ can retry (eval-svc-06-F1)', async () => {
      const transientError = new Error('DB connection timeout');
      const { worker, sseEventBus } = makeWorker({
        finalizeImpl: () => Promise.reject(transientError),
      });

      const job = { data: { runId: 'run-err' } } as Job<RunFinalizePayload>;
      await expect(worker.process(job)).rejects.toThrow('DB connection timeout');

      // publish should NOT fire when finalize() throws — the run was not
      // successfully finalized and no terminal SSE frame should go out.
      expect(sseEventBus.publish).not.toHaveBeenCalled();
    });
  });
});
