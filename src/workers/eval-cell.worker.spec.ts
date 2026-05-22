import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-cell-status.enum';
import { EvalRunStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-status.enum';
import { EvalTypeENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-type.enum';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { EvalCellWorkerBase } from './eval-cell.worker';
import { EvaluatorService } from '../evaluator/evaluator.service';
import { LocalCostCalculator } from '../costCalculator/local-cost-calculator';
import { DriverRegistry } from '../llmMcpClient/drivers';
import { MockLLMDriver } from '../llmMcpClient/drivers/mock.driver';
import { DriverError } from '../llmMcpClient/errors';
import { SseEventBus } from '../sse/sse-event-bus';
import { EvalCellQueueService } from './eval-cell-queue.service';

function makeCell(overrides = {}) {
  return {
    id: 'cell-1',
    runId: 'run-1',
    provider: EvalProviderENUM.ANTHROPIC,
    modelId: 'claude-3',
    status: EvalRunCellStatusENUM.PENDING,
    attempt: 0,
    ...overrides,
  };
}

function makeRun(overrides = {}) {
  return {
    id: 'run-1',
    testCaseId: 'tc-1',
    testCaseSnapshot: {
      evalType: EvalTypeENUM.JSON_EXACT,
      expectedJson: { amount: 2400 },
      evalPrompt: null,
      systemPrompt: 'You are a billing assistant.',
      userPrompt: 'Convert this email to invoice JSON.',
      inputData: 'Bill Acme $2400.',
    },
    status: EvalRunStatusENUM.PENDING,
    totalCells: 1,
    completedCells: 0,
    passedCells: 0,
    failedCells: 0,
    erroredCells: 0,
    ...overrides,
  };
}

describe('EvalCellWorkerBase', () => {
  let worker: EvalCellWorkerBase;
  let cellsRepo: jest.Mocked<{
    findOne: jest.Mock;
    find: jest.Mock;
    update: jest.Mock;
    query?: jest.Mock;
  }>;
  let runsRepo: jest.Mocked<{
    findOne: jest.Mock;
    update: jest.Mock;
    query: jest.Mock;
  }>;
  let evaluator: jest.Mocked<Pick<EvaluatorService, 'evaluate'>>;
  let costCalc: jest.Mocked<Pick<LocalCostCalculator, 'calculateCost'>>;
  let driverRegistry: DriverRegistry;
  let mockDriver: MockLLMDriver;
  let sseEventBus: jest.Mocked<Pick<SseEventBus, 'publish'>>;
  let queueService: jest.Mocked<
    Pick<EvalCellQueueService, 'enqueueRunFinalize'>
  >;

  beforeEach(() => {
    mockDriver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driverRegistry = new DriverRegistry();
    driverRegistry.register(EvalProviderENUM.ANTHROPIC, mockDriver);

    cellsRepo = { findOne: jest.fn(), find: jest.fn(), update: jest.fn() };
    runsRepo = { findOne: jest.fn(), update: jest.fn(), query: jest.fn() };
    evaluator = {
      evaluate: jest.fn().mockResolvedValue({
        status: EvalRunCellStatusENUM.PASSED,
        judgeVerdict: null,
        diffSummary: null,
        errorCode: null,
      }),
    };
    costCalc = { calculateCost: jest.fn().mockResolvedValue(0.001) };
    sseEventBus = { publish: jest.fn() };
    queueService = {
      enqueueRunFinalize: jest.fn().mockResolvedValue(undefined),
    };

    worker = new EvalCellWorkerBase(
      cellsRepo as never,
      runsRepo as never,
      evaluator as never,
      costCalc as never,
      driverRegistry,
      sseEventBus as never,
      queueService as never,
    );
  });

  it('processes a cell to PASSED and increments run counters', async () => {
    cellsRepo.findOne.mockResolvedValue(makeCell());
    runsRepo.findOne
      .mockResolvedValueOnce(makeRun())
      // After UPDATE, completedCells is 1 (DB was already incremented)
      .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));

    mockDriver.queueResponse({
      toolCalls: [],
      textContent: JSON.stringify({ amount: 2400 }),
      tokens: { in: 100, out: 50 },
    });

    const job = { data: { cellId: 'cell-1', runId: 'run-1' } };
    await worker.process(job as never);

    expect(cellsRepo.update).toHaveBeenCalledWith(
      'cell-1',
      expect.objectContaining({
        status: EvalRunCellStatusENUM.PASSED,
      }),
    );
    expect(runsRepo.query).toHaveBeenCalled();
    expect(sseEventBus.publish).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({
        type: 'cell.completed',
      }),
    );
    expect(queueService.enqueueRunFinalize).toHaveBeenCalledWith({
      runId: 'run-1',
    });
  });

  it('marks cell as FAILED when model output is not valid JSON', async () => {
    cellsRepo.findOne.mockResolvedValue(makeCell());
    runsRepo.findOne
      .mockResolvedValueOnce(makeRun())
      .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));

    mockDriver.queueResponse({
      toolCalls: [],
      textContent: 'Sorry, I cannot produce JSON right now.',
      tokens: { in: 10, out: 5 },
    });

    const job = { data: { cellId: 'cell-1', runId: 'run-1' } };
    await worker.process(job as never);

    expect(cellsRepo.update).toHaveBeenCalledWith(
      'cell-1',
      expect.objectContaining({
        status: EvalRunCellStatusENUM.FAILED,
        errorCode: 'MODEL_OUTPUT_INVALID_JSON',
      }),
    );
    expect(evaluator.evaluate).not.toHaveBeenCalled();
  });

  it('skips gracefully when cell not found', async () => {
    cellsRepo.findOne.mockResolvedValue(null);
    const job = { data: { cellId: 'missing', runId: 'run-1' } };
    await expect(worker.process(job as never)).resolves.not.toThrow();
  });

  it('skips gracefully when cell is already in terminal status', async () => {
    // Issue 8 guard: sibling short-circuit marks cell ERRORED before job fires
    cellsRepo.findOne.mockResolvedValue(
      makeCell({ status: EvalRunCellStatusENUM.ERRORED }),
    );
    const job = { data: { cellId: 'cell-1', runId: 'run-1' } };
    await worker.process(job as never);

    // Should not have tried to run the model or update the run
    expect(runsRepo.findOne).not.toHaveBeenCalled();
    expect(queueService.enqueueRunFinalize).not.toHaveBeenCalled();
  });

  describe('Issue 7 — finalize gate off-by-one fix', () => {
    it('enqueues finalize after BOTH cells complete in a 2-cell run', async () => {
      // Simulate a 2-cell run: process cell-1 first, then cell-2.
      // After cell-1 completes: completedCells = 1, totalCells = 2 → no finalize.
      // After cell-2 completes: completedCells = 2, totalCells = 2 → finalize.

      // --- Cell 1 ---
      cellsRepo.findOne
        .mockResolvedValueOnce(makeCell({ id: 'cell-1' }))
        .mockResolvedValueOnce(makeCell({ id: 'cell-2' }));
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 0 })) // initial load
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 1 })) // after cell-1 UPDATE
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 1 })) // initial load cell-2
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 2 })); // after cell-2 UPDATE

      for (let i = 0; i < 2; i++) {
        mockDriver.queueResponse({
          toolCalls: [],
          textContent: JSON.stringify({ amount: 2400 }),
          tokens: { in: 100, out: 50 },
        });
      }

      // Process cell-1
      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);
      // After cell-1: completedCells = 1 < totalCells = 2, no finalize yet
      expect(queueService.enqueueRunFinalize).not.toHaveBeenCalled();

      // Process cell-2
      // need a fresh worker with a re-registered driver response
      driverRegistry.register(EvalProviderENUM.ANTHROPIC, mockDriver);
      await worker.process({
        data: { cellId: 'cell-2', runId: 'run-1' },
      } as never);
      // After cell-2: completedCells = 2 >= totalCells = 2 → finalize
      expect(queueService.enqueueRunFinalize).toHaveBeenCalledTimes(1);
      expect(queueService.enqueueRunFinalize).toHaveBeenCalledWith({
        runId: 'run-1',
      });
    });

    it('does NOT enqueue finalize prematurely after first cell with the old +1 logic', async () => {
      // This test explicitly verifies the fix: old code did completedCells + 1 >= totalCells
      // which would fire finalize when completedCells = 1 and totalCells = 2.
      // New code: completedCells >= totalCells — 1 >= 2 is false, no premature fire.
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 0 }))
        // After UPDATE the DB row has completedCells = 1 (not 2)
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 1 }));

      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ amount: 2400 }),
        tokens: { in: 100, out: 50 },
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);
      // completedCells = 1 < totalCells = 2 → finalize should NOT fire
      expect(queueService.enqueueRunFinalize).not.toHaveBeenCalled();
    });
  });

  describe('Issue 8 — PROVIDER_AUTH_FAIL slice short-circuit', () => {
    it('marks sibling PENDING cells ERRORED and emits SSE when auth fails', async () => {
      // 3-cell run: cell-1 fails with PROVIDER_AUTH_FAIL, cells 2+3 should be short-circuited.
      const run3 = makeRun({ totalCells: 3, completedCells: 0 });
      const cell2 = makeCell({
        id: 'cell-2',
        status: EvalRunCellStatusENUM.PENDING,
      });
      const cell3 = makeCell({
        id: 'cell-3',
        status: EvalRunCellStatusENUM.PENDING,
      });

      cellsRepo.findOne.mockResolvedValue(makeCell()); // initial load of cell-1
      runsRepo.findOne
        .mockResolvedValueOnce(run3) // initial run load
        // After cell-1 error counter update: completedCells = 1
        .mockResolvedValueOnce(makeRun({ totalCells: 3, completedCells: 1 }))
        // shortCircuitSlice: after cell-2 errored: completedCells = 2
        .mockResolvedValueOnce(makeRun({ totalCells: 3, completedCells: 2 }))
        // shortCircuitSlice: after cell-3 errored: completedCells = 3 → finalize
        .mockResolvedValueOnce(makeRun({ totalCells: 3, completedCells: 3 }));
      // H2 fix: the catch block must NOT fire a 5th findOne after shortCircuitSlice
      // already enqueued finalize. If the old double-enqueue bug were still present,
      // this 5th mock returning a "complete" run would trigger a second finalize call
      // and the toHaveBeenCalledTimes(1) assertion below would catch it.
      // With the fix, the catch block skips its gate check entirely (sliceEnqueuedFinalize=true),
      // so this mock value is never consumed — confirming no 5th call happens.
      runsRepo.findOne.mockResolvedValueOnce(
        makeRun({ totalCells: 3, completedCells: 3 }),
      );

      // find() in shortCircuitSlice returns cells 2+3
      cellsRepo.find = jest.fn().mockResolvedValue([cell2, cell3]);

      // Make the driver throw PROVIDER_AUTH_FAIL
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: '{}',
        tokens: { in: 10, out: 5 },
      });
      driverRegistry.register(EvalProviderENUM.ANTHROPIC, {
        provider: EvalProviderENUM.ANTHROPIC,
        invoke: jest
          .fn()
          .mockRejectedValue(
            new DriverError('PROVIDER_AUTH_FAIL', 'Invalid API key'),
          ),
      });

      await expect(
        worker.process({ data: { cellId: 'cell-1', runId: 'run-1' } } as never),
      ).resolves.not.toThrow(); // PROVIDER_AUTH_FAIL is NOT re-thrown

      // cell-1 marked ERRORED
      expect(cellsRepo.update).toHaveBeenCalledWith(
        'cell-1',
        expect.objectContaining({
          status: EvalRunCellStatusENUM.ERRORED,
          errorCode: 'PROVIDER_AUTH_FAIL',
        }),
      );

      // sibling cells also marked ERRORED
      expect(cellsRepo.update).toHaveBeenCalledWith(
        'cell-2',
        expect.objectContaining({
          status: EvalRunCellStatusENUM.ERRORED,
          errorCode: 'PROVIDER_AUTH_FAIL',
        }),
      );
      expect(cellsRepo.update).toHaveBeenCalledWith(
        'cell-3',
        expect.objectContaining({
          status: EvalRunCellStatusENUM.ERRORED,
          errorCode: 'PROVIDER_AUTH_FAIL',
        }),
      );

      // SSE emitted for all 3 cells
      interface SseCall {
        type: string;
        data: { cellId: string };
      }
      const cellCompletedEvents = (sseEventBus.publish as jest.Mock).mock.calls
        .map(([, ev]: [string, SseCall]) => ev)
        .filter((ev) => ev.type === 'cell.completed')
        .map((ev) => ev.data.cellId);
      expect(cellCompletedEvents).toContain('cell-1');
      expect(cellCompletedEvents).toContain('cell-2');
      expect(cellCompletedEvents).toContain('cell-3');

      // Finalize enqueued exactly once — not twice (H2). The catch block's own
      // finalize gate must be suppressed when shortCircuitSlice already fired it.
      expect(queueService.enqueueRunFinalize).toHaveBeenCalledWith({
        runId: 'run-1',
      });
      expect(queueService.enqueueRunFinalize).toHaveBeenCalledTimes(1);
    });
  });

  describe('M3 — retriable errors re-throw so BullMQ retries', () => {
    it('re-throws PROVIDER_5XX so BullMQ retries', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun()) // initial run load
        // Finalize gate re-check in catch block (completedCells < totalCells → no finalize)
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 1 }));
      runsRepo.query.mockResolvedValue(undefined);

      driverRegistry.register(EvalProviderENUM.ANTHROPIC, {
        provider: EvalProviderENUM.ANTHROPIC,
        invoke: jest
          .fn()
          .mockRejectedValue(new DriverError('PROVIDER_5XX', 'Upstream 503')),
      });

      await expect(
        worker.process({ data: { cellId: 'cell-1', runId: 'run-1' } } as never),
      ).rejects.toThrow('Upstream 503');

      // Cell must be persisted as ERRORED BEFORE the re-throw so the UI shows
      // the error state even while BullMQ is mid-retry.
      expect(cellsRepo.update).toHaveBeenCalledWith(
        'cell-1',
        expect.objectContaining({
          status: EvalRunCellStatusENUM.ERRORED,
          errorCode: 'PROVIDER_5XX',
        }),
      );
    });

    it('re-throws PROVIDER_RATE_LIMIT so BullMQ retries', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun()) // initial run load
        // Finalize gate re-check in catch block (completedCells < totalCells → no finalize)
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 1 }));
      runsRepo.query.mockResolvedValue(undefined);

      driverRegistry.register(EvalProviderENUM.ANTHROPIC, {
        provider: EvalProviderENUM.ANTHROPIC,
        invoke: jest
          .fn()
          .mockRejectedValue(
            new DriverError('PROVIDER_RATE_LIMIT', 'Rate limit exceeded'),
          ),
      });

      await expect(
        worker.process({ data: { cellId: 'cell-1', runId: 'run-1' } } as never),
      ).rejects.toThrow('Rate limit exceeded');

      expect(cellsRepo.update).toHaveBeenCalledWith(
        'cell-1',
        expect.objectContaining({
          status: EvalRunCellStatusENUM.ERRORED,
          errorCode: 'PROVIDER_RATE_LIMIT',
        }),
      );
    });

    it('does NOT re-throw PROVIDER_AUTH_FAIL (non-retriable)', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun()) // initial run load
        // shortCircuitSlice finalize gate: no siblings, sliceEnqueuedFinalize=false
        // catch block finalize gate: completedCells < totalCells → no finalize
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 1 }));
      runsRepo.query.mockResolvedValue(undefined);
      cellsRepo.find = jest.fn().mockResolvedValue([]);

      driverRegistry.register(EvalProviderENUM.ANTHROPIC, {
        provider: EvalProviderENUM.ANTHROPIC,
        invoke: jest
          .fn()
          .mockRejectedValue(
            new DriverError('PROVIDER_AUTH_FAIL', 'Invalid API key'),
          ),
      });

      await expect(
        worker.process({ data: { cellId: 'cell-1', runId: 'run-1' } } as never),
      ).resolves.not.toThrow();
    });
  });
});
