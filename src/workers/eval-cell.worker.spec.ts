import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-cell-status.enum';
import { EvalRunStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-status.enum';
import { EvalTypeENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-type.enum';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { EvalCellWorker } from './eval-cell.worker';
import { EvaluatorService } from '../evaluator/evaluator.service';
import { LocalCostCalculator } from '../costCalculator/local-cost-calculator';
import { DriverRegistry } from '../llmMcpClient/drivers';
import { MockLLMDriver } from '../llmMcpClient/drivers/mock.driver';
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

describe('EvalCellWorker', () => {
  let worker: EvalCellWorker;
  let cellsRepo: jest.Mocked<{
    findOne: jest.Mock;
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

    cellsRepo = { findOne: jest.fn(), update: jest.fn() };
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

    worker = new EvalCellWorker(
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
      .mockResolvedValueOnce(makeRun({ completedCells: 0, totalCells: 1 }));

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
      .mockResolvedValueOnce(makeRun({ completedCells: 0, totalCells: 1 }));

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
});
