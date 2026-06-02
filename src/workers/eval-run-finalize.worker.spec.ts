import { EvalRunFinalizeWorker } from './eval-run-finalize.worker.js';
import type { RunsService } from '../runs/runs.service.js';
import type { SseEventBus } from '../sse/sse-event-bus.js';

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
});
