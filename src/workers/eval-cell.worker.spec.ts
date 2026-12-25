import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { In } from 'typeorm';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalRunStatusENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalCellWorkerBase } from './eval-cell.worker.js';
import {
  TERMINAL_CELL_STATUSES,
  NON_TERMINAL_CELL_STATUSES,
} from '../run-cells/cell-status.util.js';
import { EvaluatorService } from '../evaluator/evaluator.service.js';
import { LocalCostCalculator } from '../costCalculator/local-cost-calculator.js';
import { DriverRegistry } from '../llmMcpClient/drivers/index.js';
import { MockLLMDriver } from '../llmMcpClient/drivers/mock.driver.js';
import { DriverError } from '../llmMcpClient/errors.js';
import { SseEventBus } from '../sse/sse-event-bus.js';
import { EvalCellQueueService } from './eval-cell-queue.service.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import { ProviderRateLimiter } from '../rateLimiter/provider-rate-limiter.js';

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
    count: jest.Mock;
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
  let settingsService: { getResolved: jest.Mock };
  // EVALCELLWORK-1-5(a): hoisted so a test can spy on acquire() and assert the
  // shared per-provider budget is consumed with the cell's provider.
  let rateLimiter: ProviderRateLimiter;

  beforeEach(() => {
    mockDriver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    driverRegistry = new DriverRegistry();
    driverRegistry.register(EvalProviderENUM.ANTHROPIC, mockDriver);

    cellsRepo = {
      findOne: jest.fn(),
      find: jest.fn(),
      // M2: terminal writes go through markCellTerminal, which reads
      // UpdateResult.affected to gate the counter increment. Default to a
      // successful transition (affected: 1); tests for the
      // already-terminal/no-transition path override with affected: 0.
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      // Default to 0 terminal cells — tests that expect finalize to fire override
      // this to >= totalCells. The new gate logic queries run_cells directly
      // (not the cached `runs.completedCells` counter), so each finalize-firing
      // assertion needs an explicit `cellsRepo.count.mockResolvedValueOnce(N)`.
      count: jest.fn().mockResolvedValue(0),
      // eval-svc-9: shortCircuitSlice now uses bulk query instead of find+update loop.
      // Default to empty array (no siblings); tests override with the sibling rows.
      query: jest.fn().mockResolvedValue([]),
    };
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
    settingsService = {
      getResolved: jest.fn().mockResolvedValue({
        judgeModelProvider: EvalProviderENUM.ANTHROPIC,
        judgeModelId: 'claude-sonnet-5-6',
        ollamaBaseUrl: 'http://localhost:11434',
        anthropicApiKey: 'test-key',
        openaiApiKey: null,
        geminiApiKey: null,
      }),
    };
    // Real ProviderRateLimiter is cheap/side-effect-free for these tests —
    // a single acquire() per test never contends for a slot.
    rateLimiter = new ProviderRateLimiter();

    worker = new EvalCellWorkerBase(
      cellsRepo as never,
      runsRepo as never,
      evaluator as never,
      costCalc as never,
      driverRegistry,
      sseEventBus as never,
      queueService as never,
      settingsService as never,
      rateLimiter,
    );
  });

  it('processes a cell to PASSED and increments run counters', async () => {
    cellsRepo.findOne.mockResolvedValue(makeCell());
    runsRepo.findOne
      .mockResolvedValueOnce(makeRun())
      // After UPDATE, completedCells is 1 (DB was already incremented)
      .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
    // 1-cell run, 1 terminal cell after this one finishes → finalize fires.
    cellsRepo.count.mockResolvedValueOnce(1);

    mockDriver.queueResponse({
      toolCalls: [],
      textContent: JSON.stringify({ amount: 2400 }),
      tokens: { in: 100, out: 50 },
    });

    const job = { data: { cellId: 'cell-1', runId: 'run-1' } };
    await worker.process(job as never);

    expect(cellsRepo.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cell-1' }),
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

  it('EVALSVC-BUG-018: a resolved-null cost persists costUsd=NULL + COST_CALC_UNAVAILABLE', async () => {
    cellsRepo.findOne.mockResolvedValue(makeCell());
    runsRepo.findOne
      .mockResolvedValueOnce(makeRun())
      .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
    cellsRepo.count.mockResolvedValueOnce(1);
    // Unknown (provider, model) rate: calculateCost RESOLVES null (not throws) —
    // the branch the pre-fix code let slip through with no per-cell signal.
    costCalc.calculateCost.mockResolvedValueOnce(null);
    mockDriver.queueResponse({
      toolCalls: [],
      textContent: JSON.stringify({ amount: 2400 }),
      tokens: { in: 100, out: 50 },
    });

    await worker.process({
      data: { cellId: 'cell-1', runId: 'run-1' },
    } as never);

    // Cell keeps its evaluator-derived status (PASSED) but carries a null cost
    // AND the documented COST_CALC_UNAVAILABLE code so the under-count is visible.
    expect(cellsRepo.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cell-1' }),
      expect.objectContaining({
        status: EvalRunCellStatusENUM.PASSED,
        costUsd: null,
        errorCode: 'COST_CALC_UNAVAILABLE',
      }),
    );
  });

  describe("the judge's cost (eval-svc-003-07)", () => {
    const usage = {
      provider: EvalProviderENUM.OPENAI,
      modelId: 'judge-model',
      tokens: { in: 30, out: 10 },
    };

    async function grade(modelUsd: number | null, judgeUsd: number | null) {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne.mockResolvedValue(makeRun());
      evaluator.evaluate.mockResolvedValueOnce({
        status: EvalRunCellStatusENUM.PASSED,
        judgeVerdict: { equivalent: true, reasoning: 'ok', usage },
        diffSummary: null,
        errorCode: null,
      });
      costCalc.calculateCost.mockImplementation(({ modelId }) =>
        Promise.resolve(modelId === 'judge-model' ? judgeUsd : modelUsd),
      );
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ amount: 2400 }),
        tokens: { in: 100, out: 50 },
      });
      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);
      return cellsRepo.update.mock.calls.at(-1)?.[1] as {
        costUsd: number | null;
        errorCode: string | null;
        tokensIn: number;
      };
    }

    it('is part of the cost of the cell and of the run', async () => {
      const cell = await grade(0.001, 0.02);
      expect(costCalc.calculateCost).toHaveBeenCalledWith(usage);
      expect(cell.costUsd).toBeCloseTo(0.021, 8);
      expect(cell.errorCode).toBeNull();
      // The tokens stay those of the model under test.
      expect(cell.tokensIn).toBe(100);
      const increment = runsRepo.query.mock.calls.find(([sql]) =>
        String(sql).includes('"totalCostUsd"'),
      ) as [string, unknown[]];
      expect(increment[1][3]).toBeCloseTo(0.021, 8);
    });

    it.each([
      ['the judge', 0.001, null, 0.001],
      ['the model', null, 0.02, 0.02],
    ])(
      'says so when the price of %s is unknown and keeps the other',
      async (_, modelUsd, judgeUsd, costUsd) => {
        expect(await grade(modelUsd, judgeUsd)).toMatchObject({
          costUsd,
          errorCode: 'COST_CALC_UNAVAILABLE',
        });
      },
    );
  });

  it('EVALSVC-BUG-003: an ERRORED (JUDGE_UNAVAILABLE) evaluator result increments erroredCells, not failedCells', async () => {
    cellsRepo.findOne.mockResolvedValue(makeCell());
    runsRepo.findOne
      .mockResolvedValueOnce(makeRun())
      .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
    cellsRepo.count.mockResolvedValueOnce(1);
    // Simulate the evaluator mapping a judge outage to ERRORED (the fix under
    // test) rather than FAILED — pre-fix, EvaluatorResult.status could only be
    // PASSED|FAILED, so this shape never existed and the worker always
    // counted a judge outage as a failedCells increment.
    evaluator.evaluate.mockResolvedValueOnce({
      status: EvalRunCellStatusENUM.ERRORED,
      judgeVerdict: { equivalent: false, unavailable: true, reasoning: 'x' },
      diffSummary: null,
      errorCode: 'JUDGE_UNAVAILABLE',
    });

    mockDriver.queueResponse({
      toolCalls: [],
      textContent: JSON.stringify({ amount: 2400 }),
      tokens: { in: 100, out: 50 },
    });

    await worker.process({
      data: { cellId: 'cell-1', runId: 'run-1' },
    } as never);

    expect(cellsRepo.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cell-1' }),
      expect.objectContaining({ status: EvalRunCellStatusENUM.ERRORED }),
    );
    // passedDelta=0, failedDelta=0, erroredDelta=1 — not a failedCells bump.
    expect(runsRepo.query).toHaveBeenCalledWith(
      expect.stringContaining('"erroredCells" = "erroredCells" + $3'),
      [0, 0, 1, expect.any(Number), 'run-1'],
    );
    const completedCall = (sseEventBus.publish as jest.Mock).mock.calls.find(
      ([, ev]: [string, { type: string }]) => ev.type === 'cell.completed',
    ) as [string, { type: string; data: Record<string, unknown> }] | undefined;
    expect(completedCall).toBeDefined();
    expect(completedCall![1].data).toEqual({
      cellId: 'cell-1',
      status: EvalRunCellStatusENUM.ERRORED,
      passedDelta: 0,
      failedDelta: 0,
      erroredDelta: 1,
      costDelta: 0.001, // costCalc mock default (see beforeEach)
    });
  });

  it('errors the cell with INVALID_SNAPSHOT when testCaseSnapshot fails validation (M7)', async () => {
    cellsRepo.findOne.mockResolvedValue(makeCell());
    // Snapshot missing required fields (systemPrompt/userPrompt/inputData).
    runsRepo.findOne.mockResolvedValueOnce(
      makeRun({ testCaseSnapshot: { evalType: EvalTypeENUM.JSON_EXACT } }),
    );

    const job = { data: { cellId: 'cell-1', runId: 'run-1' } };
    await worker.process(job as never);

    expect(cellsRepo.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cell-1' }),
      expect.objectContaining({
        status: EvalRunCellStatusENUM.ERRORED,
        errorCode: 'INVALID_SNAPSHOT',
      }),
    );
    // The model driver must never be invoked on a bad snapshot.
    expect(mockDriver.invocations).toHaveLength(0);
  });

  // EVALCELLWORK-1-5(b): the INVALID_SNAPSHOT branch's tail (counter increment,
  // cell.completed SSE, and the isRunTerminal/finalize enqueue) was previously
  // unasserted — a regression that dropped any of the three would ship green.
  it('EVALCELLWORK-1-5: INVALID_SNAPSHOT increments counters, emits SSE, and enqueues finalize', async () => {
    cellsRepo.findOne.mockResolvedValue(makeCell());
    runsRepo.findOne
      // Initial load: a 1-cell run with a snapshot missing required fields.
      .mockResolvedValueOnce(
        makeRun({
          totalCells: 1,
          completedCells: 0,
          testCaseSnapshot: { evalType: EvalTypeENUM.JSON_EXACT },
        }),
      )
      // isRunTerminal re-check after the cell is errored.
      .mockResolvedValueOnce(makeRun({ totalCells: 1, completedCells: 1 }));
    // Cells-table gate: the one cell is now terminal → finalize should fire.
    cellsRepo.count.mockResolvedValueOnce(1);

    await worker.process({
      data: { cellId: 'cell-1', runId: 'run-1' },
    } as never);

    // Cell written ERRORED / INVALID_SNAPSHOT (gated by markCellTerminal).
    expect(cellsRepo.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cell-1' }),
      expect.objectContaining({
        status: EvalRunCellStatusENUM.ERRORED,
        errorCode: 'INVALID_SNAPSHOT',
      }),
    );
    expect(mockDriver.invocations).toHaveLength(0);

    // (1) run counters bumped: completedCells+1 AND erroredCells+1, scoped to run-1.
    expect(runsRepo.query).toHaveBeenCalledWith(
      expect.stringContaining('"erroredCells" = "erroredCells" + 1'),
      ['run-1'],
    );

    // (2) cell.completed SSE emitted with erroredDelta=1 (and zero cost/pass/fail).
    const completedCall = (sseEventBus.publish as jest.Mock).mock.calls.find(
      ([, ev]: [string, { type: string }]) => ev.type === 'cell.completed',
    ) as [string, { type: string; data: Record<string, unknown> }] | undefined;
    expect(completedCall).toBeDefined();
    expect(completedCall![0]).toBe('run-1');
    expect(completedCall![1].data).toEqual({
      cellId: 'cell-1',
      status: EvalRunCellStatusENUM.ERRORED,
      passedDelta: 0,
      failedDelta: 0,
      erroredDelta: 1,
      costDelta: 0,
    });

    // (3) run is now terminal → finalize enqueued exactly once.
    expect(queueService.enqueueRunFinalize).toHaveBeenCalledWith({
      runId: 'run-1',
    });
    expect(queueService.enqueueRunFinalize).toHaveBeenCalledTimes(1);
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
      expect.objectContaining({ id: 'cell-1' }),
      expect.objectContaining({
        status: EvalRunCellStatusENUM.FAILED,
        errorCode: 'MODEL_OUTPUT_INVALID_JSON',
      }),
    );
    expect(evaluator.evaluate).not.toHaveBeenCalled();
  });

  describe('markdown code fence JSON fallback', () => {
    it.each([
      ['```json\n{"amount": 2400}\n```'],
      ['```JSON\r\n{"amount": 2400}\r\n```'],
      ['```\n{"amount": 2400}\n```'],
      ['  \n```json {"amount": 2400} ```\n  '],
      ['```json{"amount": 2400}```'],
    ])('strips outer markdown fence and parses JSON (%s)', async (fenced) => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun())
        .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);

      mockDriver.queueResponse({
        toolCalls: [],
        textContent: fenced,
        tokens: { in: 10, out: 5 },
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(evaluator.evaluate).toHaveBeenCalledWith(
        expect.objectContaining({
          capturedJson: { amount: 2400 },
        }),
      );
      expect(cellsRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cell-1' }),
        expect.objectContaining({
          status: EvalRunCellStatusENUM.PASSED,
          errorCode: null,
        }),
      );
    });

    it('preserves embedded triple backticks inside JSON string values wrapped in an outer fence', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun())
        .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);

      mockDriver.queueResponse({
        toolCalls: [],
        textContent: '```json\n{"snippet": "```code```"}\n```',
        tokens: { in: 10, out: 5 },
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(evaluator.evaluate).toHaveBeenCalledWith(
        expect.objectContaining({
          capturedJson: { snippet: '```code```' },
        }),
      );
    });

    it.each([
      ['```json\n{not valid json}\n```'],
      ['```\nnot json at all\n```'],
      ['Here is the JSON:\n```json\n{"amount": 2400}\n```'],
      ['```json\n{"amount": 2400}'],
      ['```json\n{"a": 1}\n```\n\n```json\n{"b": 2}\n```'],
      ['```json\n\n```'],
      ['```\n   \n```'],
      ['```javascript\n{"amount": 2400}\n```'],
    ])(
      'still fails with MODEL_OUTPUT_INVALID_JSON on invalid fenced/unclosed output (%s)',
      async (bad) => {
        cellsRepo.findOne.mockResolvedValue(makeCell());
        runsRepo.findOne
          .mockResolvedValueOnce(makeRun())
          .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));

        mockDriver.queueResponse({
          toolCalls: [],
          textContent: bad,
          tokens: { in: 10, out: 5 },
        });

        await worker.process({
          data: { cellId: 'cell-1', runId: 'run-1' },
        } as never);

        expect(cellsRepo.update).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'cell-1' }),
          expect.objectContaining({
            status: EvalRunCellStatusENUM.FAILED,
            errorCode: 'MODEL_OUTPUT_INVALID_JSON',
          }),
        );
        expect(evaluator.evaluate).not.toHaveBeenCalled();
      },
    );
  });

  // Phase B: a truncated (output cap) or refused response is scored ERRORED
  // (its own erroredCells bucket), NOT FAILED — while a complete-but-wrong
  // answer stays FAILED and a PASSED result stays PASSED.
  describe('Phase B — truncation/refusal → ERRORED (not FAILED)', () => {
    it('scores a max_tokens-truncated response ERRORED/MODEL_OUTPUT_TRUNCATED, erroredDelta 1 failedDelta 0', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun())
        .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);
      // Truncated JSON — parse fails; the finishReason, not the parse error,
      // decides the bucket.
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: '{"amount": 24',
        tokens: { in: 10, out: 5 },
        finishReason: 'length',
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(cellsRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cell-1' }),
        expect.objectContaining({
          status: EvalRunCellStatusENUM.ERRORED,
          errorCode: 'MODEL_OUTPUT_TRUNCATED',
        }),
      );
      // erroredDelta 1, passedDelta 0, failedDelta 0 (the ERRORED bucket).
      expect(runsRepo.query).toHaveBeenCalledWith(
        expect.stringContaining('"erroredCells" = "erroredCells" + $3'),
        [0, 0, 1, expect.any(Number), 'run-1'],
      );
    });

    it('scores a refusal ERRORED/MODEL_REFUSED', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun())
        .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: 'I cannot help with that request.',
        tokens: { in: 10, out: 5 },
        finishReason: 'refusal',
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(cellsRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cell-1' }),
        expect.objectContaining({
          status: EvalRunCellStatusENUM.ERRORED,
          errorCode: 'MODEL_REFUSED',
        }),
      );
    });

    it('a complete-but-wrong response (finishReason stop, invalid JSON) stays FAILED', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun())
        .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: 'Sorry, I cannot produce JSON right now.',
        tokens: { in: 10, out: 5 },
        finishReason: 'stop',
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(cellsRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cell-1' }),
        expect.objectContaining({
          status: EvalRunCellStatusENUM.FAILED,
          errorCode: 'MODEL_OUTPUT_INVALID_JSON',
        }),
      );
      // failedDelta 1, erroredDelta 0.
      expect(runsRepo.query).toHaveBeenCalledWith(
        expect.stringContaining('"failedCells" = "failedCells" + $2'),
        [0, 1, 0, expect.any(Number), 'run-1'],
      );
    });

    it('does NOT reclassify a PASSED result even when finishReason is length', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun())
        .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);
      // Valid JSON → evaluator returns PASSED (beforeEach default). The gate
      // only redirects a FAILED, so PASSED is untouched.
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ amount: 2400 }),
        tokens: { in: 10, out: 5 },
        finishReason: 'length',
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(cellsRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cell-1' }),
        expect.objectContaining({ status: EvalRunCellStatusENUM.PASSED }),
      );
    });
  });

  it('does not parse output as JSON for a text eval (RUBRIC) and threads expectedText (H15)', async () => {
    cellsRepo.findOne.mockResolvedValue(makeCell());
    runsRepo.findOne
      .mockResolvedValueOnce(
        makeRun({
          testCaseSnapshot: {
            evalType: EvalTypeENUM.TEXT_CLOSE,
            expectedJson: null,
            expectedText: 'Smith, Jane',
            evalPrompt: null,
            systemPrompt: 'Extract the name as Last, First.',
            userPrompt: 'Name?',
            inputData: 'Jane Smith',
          },
        }),
      )
      .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
    cellsRepo.count.mockResolvedValueOnce(1);

    // Non-JSON prose — must NOT be flagged MODEL_OUTPUT_INVALID_JSON for a text eval.
    mockDriver.queueResponse({
      toolCalls: [],
      textContent: 'Smith, Jane',
      tokens: { in: 10, out: 5 },
    });

    await worker.process({
      data: { cellId: 'cell-1', runId: 'run-1' },
    } as never);

    // The evaluator is invoked with the raw text output + expectedText,
    // and no JSON parse error is produced.
    expect(evaluator.evaluate).toHaveBeenCalledWith(
      expect.objectContaining({
        evalType: EvalTypeENUM.TEXT_CLOSE,
        expectedText: 'Smith, Jane',
        capturedOutput: 'Smith, Jane',
        capturedJson: null,
      }),
    );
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
    // Sibling cells are still running, so the finalize re-check below is a no-op.
    runsRepo.findOne.mockResolvedValueOnce(makeRun({ totalCells: 2 }));
    cellsRepo.count.mockResolvedValueOnce(1);
    const job = { data: { cellId: 'cell-1', runId: 'run-1' } };
    await worker.process(job as never);

    // Should not have tried to run the model or write anything
    expect(mockDriver.invocations).toHaveLength(0);
    expect(cellsRepo.update).not.toHaveBeenCalled();
    expect(runsRepo.query).not.toHaveBeenCalled();
    expect(queueService.enqueueRunFinalize).not.toHaveBeenCalled();
  });

  // The terminal-status guard used to bare-return. If a transient failure hits
  // AFTER markCellTerminal flipped the cell terminal but BEFORE
  // enqueueRunFinalize landed (the counter UPDATE, the SSE publish, or the
  // enqueue itself), the BullMQ retry re-enters process(), sees a terminal cell
  // and returns — so the finalize job for a fully-terminal run was never
  // enqueued and the run stranded RUNNING until the next service restart
  // (StartupReconciler is OnApplicationBootstrap only).
  describe('already-terminal cell re-checks the finalize gate', () => {
    it('enqueues finalize when the retry finds the cell terminal and the run complete', async () => {
      cellsRepo.findOne.mockResolvedValue(
        makeCell({ status: EvalRunCellStatusENUM.ERRORED }),
      );
      runsRepo.findOne.mockResolvedValueOnce(
        makeRun({ totalCells: 1, completedCells: 1 }),
      );
      cellsRepo.count.mockResolvedValueOnce(1);

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(queueService.enqueueRunFinalize).toHaveBeenCalledWith({
        runId: 'run-1',
      });
      // Healing the stranded run must not re-run the cell or re-count it:
      // enqueueRunFinalize is idempotent via its deterministic jobId, and this
      // path performs no writes of its own.
      expect(mockDriver.invocations).toHaveLength(0);
      expect(cellsRepo.update).not.toHaveBeenCalled();
      expect(runsRepo.query).not.toHaveBeenCalled();
      expect(sseEventBus.publish).not.toHaveBeenCalled();
    });

    it('does NOT enqueue finalize when other cells of the run are still open', async () => {
      cellsRepo.findOne.mockResolvedValue(
        makeCell({ status: EvalRunCellStatusENUM.PASSED }),
      );
      runsRepo.findOne.mockResolvedValueOnce(
        makeRun({ totalCells: 3, completedCells: 1 }),
      );
      cellsRepo.count.mockResolvedValueOnce(1);

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(queueService.enqueueRunFinalize).not.toHaveBeenCalled();
    });
  });

  // SKIPPED (CostGuard-drained) is terminal by contract — the PG enum value and
  // the eval-svc-ui badge both exist — but it was absent from every hard-coded
  // terminal set in this worker, so a SKIPPED cell would be re-claimed by its
  // job and would never satisfy the finalize gate.
  describe('SKIPPED is treated as a terminal status', () => {
    it('does not re-run a SKIPPED cell, and still re-checks the finalize gate', async () => {
      cellsRepo.findOne.mockResolvedValue(
        makeCell({ status: EvalRunCellStatusENUM.SKIPPED }),
      );
      runsRepo.findOne.mockResolvedValueOnce(
        makeRun({ totalCells: 1, completedCells: 1 }),
      );
      cellsRepo.count.mockResolvedValueOnce(1);

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(mockDriver.invocations).toHaveLength(0);
      expect(cellsRepo.update).not.toHaveBeenCalled();
      expect(queueService.enqueueRunFinalize).toHaveBeenCalledWith({
        runId: 'run-1',
      });
    });

    it('counts SKIPPED cells toward the finalize gate', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun())
        .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ amount: 2400 }),
        tokens: { in: 100, out: 50 },
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(cellsRepo.count).toHaveBeenCalledWith({
        where: {
          runId: 'run-1',
          status: In([...TERMINAL_CELL_STATUSES]),
        },
      });
      expect(TERMINAL_CELL_STATUSES).toContain(EvalRunCellStatusENUM.SKIPPED);
    });

    it('short-circuits only the non-terminal siblings, never a SKIPPED one', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun({ totalCells: 3 }))
        .mockResolvedValueOnce(makeRun({ totalCells: 3, completedCells: 2 }));
      cellsRepo.count.mockResolvedValueOnce(2);
      cellsRepo.query = jest.fn().mockResolvedValueOnce([{ id: 'cell-2' }]);
      driverRegistry.register(EvalProviderENUM.ANTHROPIC, {
        provider: EvalProviderENUM.ANTHROPIC,
        invoke: jest
          .fn()
          .mockRejectedValue(
            new DriverError('PROVIDER_AUTH_FAIL', 'Invalid API key'),
          ),
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      const [sql, params] = cellsRepo.query.mock.calls[0] as [
        string,
        unknown[],
      ];
      // The status filter is parameterized from NON_TERMINAL_CELL_STATUSES
      // rather than the old inline `IN ('PENDING','RUNNING')` literal.
      expect(sql).not.toMatch(/IN \('PENDING'/);
      expect(params.slice(-NON_TERMINAL_CELL_STATUSES.length)).toEqual([
        ...NON_TERMINAL_CELL_STATUSES,
      ]);
      expect(params).not.toContain(EvalRunCellStatusENUM.SKIPPED);
    });
  });

  describe('write-before-publish ordering', () => {
    it('persists the terminal cell row before publishing the cell.completed SSE event', async () => {
      const order: string[] = [];
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun())
        .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);

      // Record the terminal-status persist relative to the SSE publish.
      // M2: terminal writes go through markCellTerminal (criteria is an object,
      // returns UpdateResult with affected); the RUNNING write still passes a
      // string id. We key off the patch.status either way.
      cellsRepo.update.mockImplementation(
        (_criteria: unknown, patch: { status?: string }) => {
          if (
            patch.status === EvalRunCellStatusENUM.PASSED ||
            patch.status === EvalRunCellStatusENUM.FAILED ||
            patch.status === EvalRunCellStatusENUM.ERRORED
          ) {
            order.push('persist-terminal');
          }
          return Promise.resolve({ affected: 1 });
        },
      );
      (sseEventBus.publish as jest.Mock).mockImplementation(
        (_runId: string, ev: { type: string }) => {
          if (ev.type === 'cell.completed') order.push('publish-completed');
        },
      );

      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ amount: 2400 }),
        tokens: { in: 100, out: 50 },
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      // The terminal row write must commit before a subscriber can observe the
      // completed event (memory: "SSE terminal events" — write-then-publish).
      expect(order).toEqual(['persist-terminal', 'publish-completed']);
    });
  });

  // EVALSVC-QUAL-003: named "KFLogger arg order" pre-fix, but this worker uses
  // the plain NestJS Logger (eval-svc does not adopt @kineticflux/logger) —
  // renamed to describe what it actually guards: the plain Logger's own
  // (msg, meta) call-site convention, which prevents the known
  // pino-vs-NestJS inverted-argument footgun even without a structured logger.
  describe('structured log call arg order (msg, meta)', () => {
    it('passes metadata as the second arg (msg, meta), preserving fields', async () => {
      const logSpy = jest.spyOn(worker['log'], 'log');
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun())
        .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ amount: 2400 }),
        tokens: { in: 100, out: 50 },
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      // The "Processing eval-cell job" line carries {cellId, runId} as a meta
      // object in the SECOND arg, never serialized into the message string.
      const processingCall = logSpy.mock.calls.find(
        ([msg]) => msg === 'Processing eval-cell job',
      );
      expect(processingCall).toBeDefined();
      expect(processingCall![0]).toBe('Processing eval-cell job');
      expect(processingCall![1]).toEqual({ cellId: 'cell-1', runId: 'run-1' });
    });
  });

  describe('Issue 7 — finalize gate fires only when all cells terminal', () => {
    it('enqueues finalize after BOTH cells complete in a 2-cell run', async () => {
      // Simulate a 2-cell run: process cell-1 first, then cell-2.
      // After cell-1: 1 terminal cell of 2 → no finalize.
      // After cell-2: 2 terminal cells of 2 → finalize.

      cellsRepo.findOne
        .mockResolvedValueOnce(makeCell({ id: 'cell-1' }))
        .mockResolvedValueOnce(makeCell({ id: 'cell-2' }));
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 0 })) // initial load cell-1
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 1 })) // isRunTerminal after cell-1
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 1 })) // initial load cell-2
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 2 })); // isRunTerminal after cell-2
      // Cells-table-derived gate: after cell-1 only one terminal cell, after cell-2 two.
      cellsRepo.count
        .mockResolvedValueOnce(1) // gate after cell-1
        .mockResolvedValueOnce(2); // gate after cell-2

      for (let i = 0; i < 2; i++) {
        mockDriver.queueResponse({
          toolCalls: [],
          textContent: JSON.stringify({ amount: 2400 }),
          tokens: { in: 100, out: 50 },
        });
      }

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);
      expect(queueService.enqueueRunFinalize).not.toHaveBeenCalled();

      driverRegistry.register(EvalProviderENUM.ANTHROPIC, mockDriver);
      await worker.process({
        data: { cellId: 'cell-2', runId: 'run-1' },
      } as never);
      expect(queueService.enqueueRunFinalize).toHaveBeenCalledTimes(1);
      expect(queueService.enqueueRunFinalize).toHaveBeenCalledWith({
        runId: 'run-1',
      });
    });

    it('does NOT enqueue finalize after first cell of a 2-cell run', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 0 }))
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1); // 1 terminal of 2 → not yet

      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ amount: 2400 }),
        tokens: { in: 100, out: 50 },
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);
      expect(queueService.enqueueRunFinalize).not.toHaveBeenCalled();
    });
  });

  describe('per-cell rerun finalize regression', () => {
    it('fires finalize when the rerun-and-now-complete cell tips the cells-table gate', async () => {
      // Reproduces the production bug: a 2-cell run completed (both cells terminal).
      // User clicks "↻ Re-run" on cell-1. resetForRerun() zeros run.completedCells
      // (and the sub-counters) and flips run.status back to RUNNING. cell-1 is
      // reset to PENDING and re-enqueued; cell-2 is left in its previous FAILED
      // state. The worker now processes the re-enqueued cell-1.
      //
      // OLD gate (broken): reads run.completedCells (== 1 after the worker's
      //   atomic UPDATE) and compares to totalCells (== 2) → 1 >= 2 is false →
      //   finalize NEVER fires → run stays RUNNING forever, UI stays "Running".
      //
      // NEW gate (fixed): counts terminal cells in run_cells (cell-1 just
      //   finished + cell-2 still terminal = 2) → 2 >= 2 → finalize fires.

      cellsRepo.findOne.mockResolvedValue(
        makeCell({ id: 'cell-1', status: EvalRunCellStatusENUM.PENDING }),
      );
      runsRepo.findOne
        .mockResolvedValueOnce(
          makeRun({
            totalCells: 2,
            completedCells: 0, // zeroed by resetForRerun
            failedCells: 0,
            status: EvalRunStatusENUM.RUNNING,
          }),
        )
        .mockResolvedValueOnce(
          makeRun({
            totalCells: 2,
            completedCells: 1, // bumped by the worker's atomic UPDATE for cell-1
            failedCells: 1,
            status: EvalRunStatusENUM.RUNNING,
          }),
        );
      // The cells-table gate: cell-1 just transitioned to PASSED, cell-2 still
      // FAILED from the prior run — two terminal cells, totalCells === 2.
      cellsRepo.count.mockResolvedValueOnce(2);

      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ amount: 2400 }),
        tokens: { in: 100, out: 50 },
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(queueService.enqueueRunFinalize).toHaveBeenCalledTimes(1);
      expect(queueService.enqueueRunFinalize).toHaveBeenCalledWith({
        runId: 'run-1',
      });
      // The count query targets terminal statuses only.
      expect(cellsRepo.count).toHaveBeenCalledWith({
        where: {
          runId: 'run-1',
          status: In([...TERMINAL_CELL_STATUSES]),
        },
      });
    });
  });

  describe('Issue 8 — PROVIDER_AUTH_FAIL slice short-circuit (eval-svc-9: bulk UPDATE)', () => {
    it('marks sibling PENDING cells ERRORED via bulk query and emits SSE when auth fails', async () => {
      // 3-cell run: cell-1 fails with PROVIDER_AUTH_FAIL, cells 2+3 should be short-circuited.
      const run3 = makeRun({ totalCells: 3, completedCells: 0 });

      cellsRepo.findOne.mockResolvedValue(makeCell()); // initial load of cell-1
      runsRepo.findOne
        .mockResolvedValueOnce(run3) // initial run load
        // shortCircuitSlice: isRunTerminal call (once, after bulk UPDATE)
        .mockResolvedValueOnce(makeRun({ totalCells: 3, completedCells: 3 }));
      // isRunTerminal: cells-table count after shortCircuitSlice → 3 terminal = finalize
      cellsRepo.count.mockResolvedValueOnce(3);

      // eval-svc-9: shortCircuitSlice uses bulk query; simulate it returning cells 2+3.
      cellsRepo.query = jest
        .fn()
        .mockResolvedValueOnce([{ id: 'cell-2' }, { id: 'cell-3' }]);

      // Make the driver throw PROVIDER_AUTH_FAIL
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

      // cell-1 marked ERRORED via markCellTerminal (object criteria, uses cellsRepo.update)
      expect(cellsRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cell-1' }),
        expect.objectContaining({
          status: EvalRunCellStatusENUM.ERRORED,
          errorCode: 'PROVIDER_AUTH_FAIL',
        }),
      );

      // eval-svc-9: siblings marked via bulk query (NOT via cellsRepo.update)
      expect(cellsRepo.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE run_cells'),
        expect.arrayContaining(['run-1', 'cell-1']),
      );

      // Counter bumped once for N=2 siblings (not twice individually)
      expect(runsRepo.query).toHaveBeenCalledWith(
        expect.stringContaining('"erroredCells"'),
        expect.arrayContaining([2, 'run-1']),
      );

      // SSE emitted for all 3 cells (cell-1 via catch path, cell-2 and cell-3 via shortCircuit)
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

    it('counter is incremented by N in one UPDATE when N siblings are short-circuited (eval-svc-9)', async () => {
      // 5-cell run: cell-1 auth-fails, 4 siblings should be marked in one bulk UPDATE.
      const run5 = makeRun({ totalCells: 5, completedCells: 0 });

      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(run5)
        .mockResolvedValueOnce(makeRun({ totalCells: 5, completedCells: 5 }));
      cellsRepo.count.mockResolvedValueOnce(5); // all 5 terminal → finalize

      // Bulk UPDATE returns 4 sibling ids
      const siblingIds = [
        { id: 'cell-2' },
        { id: 'cell-3' },
        { id: 'cell-4' },
        { id: 'cell-5' },
      ];
      cellsRepo.query = jest.fn().mockResolvedValueOnce(siblingIds);

      driverRegistry.register(EvalProviderENUM.ANTHROPIC, {
        provider: EvalProviderENUM.ANTHROPIC,
        invoke: jest
          .fn()
          .mockRejectedValue(
            new DriverError('PROVIDER_AUTH_FAIL', 'Invalid API key'),
          ),
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      // The run counter bump must use N=4, not four separate +1 calls.
      const runQueryCalls = (runsRepo.query as jest.Mock).mock.calls as Array<
        [string, unknown[]]
      >;
      const counterBump = runQueryCalls.find(
        ([sql, params]) =>
          typeof sql === 'string' &&
          sql.includes('"erroredCells"') &&
          Array.isArray(params) &&
          params[0] === 4,
      );
      expect(counterBump).toBeDefined();

      // SSE emitted for all 4 siblings (cell-1 was emitted in the catch path)
      interface SseCall {
        type: string;
        data: { cellId: string };
      }
      const siblingSseIds = (sseEventBus.publish as jest.Mock).mock.calls
        .map(([, ev]: [string, SseCall]) => ev)
        .filter((ev) => ev.type === 'cell.completed')
        .map((ev) => ev.data.cellId)
        .filter((id) => id !== 'cell-1');
      expect(siblingSseIds).toHaveLength(4);
    });
  });

  describe('M3/EVALSVC-BUG-002 — retriable errors re-throw so BullMQ retries', () => {
    it('re-throws PROVIDER_5XX on the first attempt WITHOUT marking the cell terminal (attempts remain)', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      // Only the initial run load happens — attemptsRemain short-circuits
      // before the finalize-gate re-check (this.runs.findOne) is ever reached.
      runsRepo.findOne.mockResolvedValueOnce(makeRun());
      runsRepo.query.mockResolvedValue(undefined);

      driverRegistry.register(EvalProviderENUM.ANTHROPIC, {
        provider: EvalProviderENUM.ANTHROPIC,
        invoke: jest
          .fn()
          .mockRejectedValue(new DriverError('PROVIDER_5XX', 'Upstream 503')),
      });

      await expect(
        worker.process({
          data: { cellId: 'cell-1', runId: 'run-1' },
          attemptsMade: 0,
          opts: { attempts: 3 },
        } as never),
      ).rejects.toThrow('Upstream 503');

      // EVALSVC-BUG-002: the cell must NOT be persisted ERRORED while attempts
      // remain — doing so would trip the terminal-status guard at the top of
      // process() on the retried attempt and turn the retry into a no-op. The
      // only cells.update call on this path is the earlier RUNNING transition
      // (EVALSVC-PERF-003: gated on status IN (PENDING, RUNNING), not a bare
      // update-by-id, so a concurrent sibling short-circuit can't be
      // resurrected back to RUNNING).
      expect(cellsRepo.update).toHaveBeenCalledTimes(1);
      expect(cellsRepo.update).toHaveBeenCalledWith(
        {
          id: 'cell-1',
          status: In([...NON_TERMINAL_CELL_STATUSES]),
        },
        { status: EvalRunCellStatusENUM.RUNNING },
      );
      expect(cellsRepo.update).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: EvalRunCellStatusENUM.ERRORED }),
      );

      // No counter increment, no cell.completed SSE, no finalize check —
      // this attempt did not produce a real terminal outcome. (The startedAt
      // RUNNING-transition query DOES run earlier — EVALSVC-BUG-017 — so assert
      // specifically that the counter-increment UPDATE never fired.)
      const counterIncrements = runsRepo.query.mock.calls.filter(([sql]) =>
        /"completedCells" = "completedCells" \+ 1/.test(sql as string),
      );
      expect(counterIncrements).toHaveLength(0);
      const completedEvents = (
        sseEventBus.publish as jest.Mock
      ).mock.calls.filter(
        ([, ev]: [string, { type: string }]) => ev.type === 'cell.completed',
      );
      expect(completedEvents).toHaveLength(0);
      expect(queueService.enqueueRunFinalize).not.toHaveBeenCalled();
    });

    it('a retried attempt actually re-invokes the model and can succeed', async () => {
      // Cell stays non-terminal (PENDING here — status is irrelevant to the
      // guard as long as it's not PASSED/FAILED/ERRORED) across both calls,
      // simulating BullMQ handing the same job back to process() again.
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun()) // attempt 1 initial load
        .mockResolvedValueOnce(makeRun()) // attempt 2 initial load
        // attempt 2 success path: isRunTerminal re-check
        .mockResolvedValueOnce(makeRun({ totalCells: 1, completedCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);
      runsRepo.query.mockResolvedValue(undefined);

      const invoke = jest
        .fn()
        .mockRejectedValueOnce(new DriverError('PROVIDER_5XX', 'Upstream 503'))
        .mockResolvedValueOnce({
          toolCalls: [],
          textContent: JSON.stringify({ amount: 2400 }),
          tokens: { in: 10, out: 5 },
        });
      driverRegistry.register(EvalProviderENUM.ANTHROPIC, {
        provider: EvalProviderENUM.ANTHROPIC,
        invoke,
      });

      // Attempt 1 (attemptsMade=0 of 3): fails, attempts remain → re-thrown,
      // cell left non-terminal.
      await expect(
        worker.process({
          data: { cellId: 'cell-1', runId: 'run-1' },
          attemptsMade: 0,
          opts: { attempts: 3 },
        } as never),
      ).rejects.toThrow('Upstream 503');

      // Attempt 2 (attemptsMade=1 of 3, as BullMQ would report on retry):
      // the model is actually re-invoked and this time succeeds.
      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
        attemptsMade: 1,
        opts: { attempts: 3 },
      } as never);

      expect(invoke).toHaveBeenCalledTimes(2);
      expect(cellsRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cell-1' }),
        expect.objectContaining({ status: EvalRunCellStatusENUM.PASSED }),
      );
      expect(queueService.enqueueRunFinalize).toHaveBeenCalledWith({
        runId: 'run-1',
      });
    });

    it('marks the cell ERRORED and still re-throws once retries are exhausted (final attempt)', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun()) // initial run load
        // Finalize gate re-check in catch block (completedCells < totalCells → no finalize)
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);
      runsRepo.query.mockResolvedValue(undefined);

      driverRegistry.register(EvalProviderENUM.ANTHROPIC, {
        provider: EvalProviderENUM.ANTHROPIC,
        invoke: jest
          .fn()
          .mockRejectedValue(new DriverError('PROVIDER_5XX', 'Upstream 503')),
      });

      // attemptsMade=2 of opts.attempts=3 → this IS the final attempt
      // (attemptsMade + 1 >= opts.attempts), mirroring BullMQ's own
      // shouldRetryJob check — no more retries are coming.
      await expect(
        worker.process({
          data: { cellId: 'cell-1', runId: 'run-1' },
          attemptsMade: 2,
          opts: { attempts: 3 },
        } as never),
      ).rejects.toThrow('Upstream 503');

      // This IS the cell's real terminal outcome, so it's persisted...
      expect(cellsRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cell-1' }),
        expect.objectContaining({
          status: EvalRunCellStatusENUM.ERRORED,
          errorCode: 'PROVIDER_5XX',
        }),
      );
      // ...counters are incremented for it...
      expect(runsRepo.query).toHaveBeenCalledWith(
        expect.stringContaining('"erroredCells"'),
        ['run-1'],
      );
      // ...and the re-throw still happens so BullMQ's own bookkeeping (which
      // independently derives the same "no attempts left" conclusion) moves
      // the job to `failed` rather than `completed`.
    });

    it('re-throws PROVIDER_RATE_LIMIT on the first attempt WITHOUT marking the cell terminal', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne.mockResolvedValueOnce(makeRun());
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
        worker.process({
          data: { cellId: 'cell-1', runId: 'run-1' },
          attemptsMade: 0,
          opts: { attempts: 3 },
        } as never),
      ).rejects.toThrow('Rate limit exceeded');

      expect(cellsRepo.update).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ status: EvalRunCellStatusENUM.ERRORED }),
      );
    });

    // TypeORM's update() drops undefined properties, so reading `.message` off
    // a non-Error throw persisted the cell as ERRORED/UNKNOWN_ERROR with a NULL
    // errorMessage — the one field an operator has to diagnose the failure.
    it('persists a readable errorMessage when a non-Error value is thrown', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun())
        .mockResolvedValueOnce(makeRun({ totalCells: 2, completedCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);
      runsRepo.query.mockResolvedValue(undefined);

      driverRegistry.register(EvalProviderENUM.ANTHROPIC, {
        provider: EvalProviderENUM.ANTHROPIC,
        invoke: jest.fn().mockRejectedValue('provider SDK rejected a string'),
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(cellsRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cell-1' }),
        expect.objectContaining({
          status: EvalRunCellStatusENUM.ERRORED,
          errorCode: 'UNKNOWN_ERROR',
          errorMessage: 'provider SDK rejected a string',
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

  // M2: the run-counter increment + cell.completed SSE must be gated on the
  // ACTUAL non-terminal→terminal transition. markCellTerminal updates the cell
  // WHERE status IN (PENDING, RUNNING) and reports `affected`; if a concurrent
  // process / BullMQ retry / post-increment failure already moved the cell to
  // terminal, `affected` is 0 and we must NOT increment the counters again.
  describe('M2 — run-counter status-gate', () => {
    it('does NOT increment counters when the terminal write affects no row (already terminal)', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne.mockResolvedValueOnce(makeRun());
      // The RUNNING-transition write and the terminal write both go through
      // cells.update. Simulate the terminal write losing the race: the row is
      // no longer PENDING/RUNNING, so affected is 0.
      cellsRepo.update.mockImplementation(
        (_criteria: unknown, patch: { status?: string }) => {
          const terminal =
            patch.status === EvalRunCellStatusENUM.PASSED ||
            patch.status === EvalRunCellStatusENUM.FAILED ||
            patch.status === EvalRunCellStatusENUM.ERRORED;
          return Promise.resolve({ affected: terminal ? 0 : 1 });
        },
      );

      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ amount: 2400 }),
        tokens: { in: 100, out: 50 },
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      // No counter UPDATE and no cell.completed SSE because no transition
      // happened. (The startedAt RUNNING-transition query DOES run earlier —
      // EVALSVC-BUG-017 — so target the counter-increment UPDATE specifically.)
      const counterIncrements = runsRepo.query.mock.calls.filter(([sql]) =>
        /"completedCells" = "completedCells" \+ 1/.test(sql as string),
      );
      expect(counterIncrements).toHaveLength(0);
      const completedEvents = (
        sseEventBus.publish as jest.Mock
      ).mock.calls.filter(
        ([, ev]: [string, { type: string }]) => ev.type === 'cell.completed',
      );
      expect(completedEvents).toHaveLength(0);
    });

    it('increments counters exactly once when the cell genuinely transitions', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne.mockResolvedValueOnce(makeRun());
      // Default mock: terminal write affects 1 row.
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ amount: 2400 }),
        tokens: { in: 100, out: 50 },
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      // Exactly one counter UPDATE on `runs` (the increment query).
      const incrementCalls = runsRepo.query.mock.calls.filter(
        ([sql]: [string]) =>
          typeof sql === 'string' && sql.includes('"completedCells"'),
      );
      expect(incrementCalls).toHaveLength(1);
    });
  });

  describe('a job of an attempt before the last rerun (eval-svc-007-02)', () => {
    it('does not run the cell, however late the rerun came', async () => {
      // Read before the rerun, claimed after it.
      cellsRepo.findOne.mockResolvedValue(makeCell({ attempt: 0 }));
      runsRepo.findOne.mockResolvedValue(makeRun());
      const row = { attempt: 1 };
      cellsRepo.update.mockImplementation((where: { attempt?: number }) =>
        Promise.resolve({
          affected:
            where.attempt === undefined || where.attempt === row.attempt
              ? 1
              : 0,
        }),
      );

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1', attempt: 0 },
      } as never);

      expect(mockDriver.invocations).toHaveLength(0);
      expect(runsRepo.query).not.toHaveBeenCalled();
      expect(sseEventBus.publish).not.toHaveBeenCalled();
    });

    it('does not write its result into the next attempt', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell({ attempt: 2 }));
      runsRepo.findOne.mockResolvedValue(makeRun());
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: '{}',
        tokens: { in: 1, out: 1 },
      });
      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1', attempt: 2 },
      } as never);
      expect(cellsRepo.update).toHaveBeenCalledTimes(2);
      for (const [where] of cellsRepo.update.mock.calls as [object][]) {
        expect(where).toMatchObject({ id: 'cell-1', attempt: 2 });
      }
    });
  });

  it('has the judge of the run grade the cell (eval-svc-002-02)', async () => {
    const judge = { provider: EvalProviderENUM.OPENAI, modelId: 'priced' };
    const run = makeRun();
    cellsRepo.findOne.mockResolvedValue(makeCell());
    runsRepo.findOne.mockResolvedValue({
      ...run,
      testCaseSnapshot: { ...(run.testCaseSnapshot as object), judge },
    });
    mockDriver.queueResponse({
      toolCalls: [],
      textContent: '{}',
      tokens: { in: 1, out: 1 },
    });
    await worker.process({
      data: { cellId: 'cell-1', runId: 'run-1', attempt: 0 },
    } as never);
    expect(evaluator.evaluate).toHaveBeenCalledWith(
      expect.objectContaining({ judge }),
    );
  });

  describe('EVALSVC-PERF-003 — RUNNING transition is gated, not an unconditional update-by-id', () => {
    it('bails out without invoking the driver when a concurrent short-circuit already claimed the cell', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne.mockResolvedValueOnce(makeRun());
      // Simulate the race: a sibling's shortCircuitSlice bulk-UPDATE marked
      // this cell ERRORED between the terminal-status guard's read (line 104)
      // and this write, so the gated `WHERE status IN (PENDING, RUNNING)`
      // update affects zero rows. Pre-fix, this write was an unconditional
      // `update(cellId, {status: RUNNING})` that always succeeded and would
      // have resurrected the cell, letting the LLM call the short-circuit
      // existed to prevent fire anyway.
      cellsRepo.update.mockResolvedValueOnce({ affected: 0 });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(mockDriver.invocations).toHaveLength(0);
      // Only the one gated RUNNING-transition write happened; no terminal
      // write, no run status flip, no SSE.
      expect(cellsRepo.update).toHaveBeenCalledTimes(1);
      expect(runsRepo.update).not.toHaveBeenCalled();
      expect(runsRepo.query).not.toHaveBeenCalled();
      expect(sseEventBus.publish).not.toHaveBeenCalled();
    });

    it('proceeds normally when the RUNNING transition succeeds', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun())
        .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ amount: 2400 }),
        tokens: { in: 100, out: 50 },
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      expect(mockDriver.invocations).toHaveLength(1);
      // EVALSVC-BUG-017 / PERF-010: the RUN-level RUNNING/startedAt transition is
      // now a gated raw UPDATE (COALESCE startedAt + status guard), not the old
      // unconditional runs.update-by-id.
      const startedAtCall = runsRepo.query.mock.calls.find(([sql]) =>
        /COALESCE\("startedAt"/.test(sql as string),
      );
      expect(startedAtCall).toBeDefined();
      // EVALCELLWORK-1-2: the IN-list PENDING/RUNNING statuses are now bound
      // params (off the enum) rather than SQL literals, so they trail the
      // status/startedAt params.
      expect(startedAtCall![1]).toEqual([
        'run-1',
        EvalRunStatusENUM.RUNNING,
        expect.any(Date),
        EvalRunStatusENUM.PENDING,
        EvalRunStatusENUM.RUNNING,
      ]);
      expect(runsRepo.update).not.toHaveBeenCalled();
    });

    it('EVALSVC-BUG-017: sets startedAt via COALESCE (first-writer-wins), never a bare overwrite', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun())
        .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ amount: 2400 }),
        tokens: { in: 100, out: 50 },
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      const startedAtCall = runsRepo.query.mock.calls.find(([sql]) =>
        /COALESCE\("startedAt"/.test(sql as string),
      );
      expect(startedAtCall).toBeDefined();
      // Gated so it never resurrects a terminal run to RUNNING.
      expect(startedAtCall![0]).toMatch(/status IN \(/);
    });
  });

  // EVALSVC-PERF-001: the model-under-test call must consume a slot from the
  // SAME shared per-provider budget the judge draws on, so total provider request
  // volume never exceeds the cap. The spec built a real ProviderRateLimiter but
  // never asserted acquire() actually fires for the cell's provider.
  describe('EVALCELLWORK-1-5(a) — shared rate-limiter acquire', () => {
    it('acquires a slot with the cell provider before invoking the model', async () => {
      const acquireSpy = jest.spyOn(rateLimiter, 'acquire');
      const invokeSpy = jest.spyOn(mockDriver, 'invoke');
      cellsRepo.findOne.mockResolvedValue(makeCell()); // provider ANTHROPIC
      runsRepo.findOne
        .mockResolvedValueOnce(makeRun())
        .mockResolvedValueOnce(makeRun({ completedCells: 1, totalCells: 1 }));
      cellsRepo.count.mockResolvedValueOnce(1);
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ amount: 2400 }),
        tokens: { in: 100, out: 50 },
      });

      await worker.process({
        data: { cellId: 'cell-1', runId: 'run-1' },
      } as never);

      // Dropping the acquire would let real request volume exceed the per-provider
      // cap. Assert it fired exactly once with the cell's provider...
      expect(acquireSpy).toHaveBeenCalledWith(EvalProviderENUM.ANTHROPIC);
      expect(acquireSpy).toHaveBeenCalledTimes(1);
      // ...and strictly BEFORE the model call (throttle precedes egress).
      expect(invokeSpy).toHaveBeenCalledTimes(1);
      expect(acquireSpy.mock.invocationCallOrder[0]).toBeLessThan(
        invokeSpy.mock.invocationCallOrder[0],
      );
    });
  });

  // EVALCELLWORK-1-4: getResolved() does an uncached findOne + AES-decrypt of
  // every provider key on each call. Resolving once PER RUN (shared across the
  // run's cells) instead of once per cell removes N-1 reads+decrypts per run and
  // gives every cell a consistent settings snapshot. The cache is keyed by runId
  // and released at finalize, so it never serves one run's snapshot to another.
  describe('settings, with a worker per provider (eval-svc-010-02)', () => {
    it('reads them once for a run and uses a corrected key at once', async () => {
      const row = {
        judgeModelProvider: EvalProviderENUM.ANTHROPIC,
        judgeModelId: 'claude-sonnet-5-6',
        ollamaBaseUrl: null,
        anthropicApiKey: 'wrong-key',
        openaiApiKey: 'openai-key',
        geminiApiKey: null,
        updatedAt: new Date(),
      };
      const settingsRepo = {
        findOne: jest.fn(() => Promise.resolve(row)),
        save: jest.fn(() => Promise.resolve(row)),
      };
      const settings = new EvalSettingsService(settingsRepo as never);
      const openaiDriver = new MockLLMDriver(EvalProviderENUM.OPENAI);
      driverRegistry.register(EvalProviderENUM.OPENAI, openaiDriver);
      const newWorker = () =>
        new EvalCellWorkerBase(
          cellsRepo as never,
          runsRepo as never,
          evaluator as never,
          costCalc as never,
          driverRegistry,
          sseEventBus as never,
          queueService as never,
          settings,
          rateLimiter,
        );
      const [anthropicWorker, openaiWorker] = [newWorker(), newWorker()];
      const run = async (
        by: EvalCellWorkerBase,
        driver: MockLLMDriver,
        provider: EvalProviderENUM,
      ) => {
        cellsRepo.findOne.mockResolvedValueOnce(makeCell({ provider }));
        driver.queueResponse({ toolCalls: [], textContent: '{}' });
        await by.process({
          data: { cellId: 'cell-1', runId: 'run-1' },
        } as never);
        return driver.invocations.at(-1)?.apiKey;
      };
      runsRepo.findOne.mockResolvedValue(makeRun({ totalCells: 2 }));
      // The OpenAI cell is the last one, so its worker finalizes the run.
      cellsRepo.count.mockResolvedValueOnce(1).mockResolvedValueOnce(2);

      const { ANTHROPIC, OPENAI } = EvalProviderENUM;
      expect(await run(anthropicWorker, mockDriver, ANTHROPIC)).toBe(
        'wrong-key',
      );
      expect(await run(openaiWorker, openaiDriver, OPENAI)).toBe('openai-key');
      expect(settingsRepo.findOne).toHaveBeenCalledTimes(1);

      row.anthropicApiKey = 'right-key';
      await settings.update({});
      expect(await run(anthropicWorker, mockDriver, ANTHROPIC)).toBe(
        'right-key',
      );
    });
  });

  // H3: the BullMQ worker's Redis connection must be drained on teardown so a
  // pod roll doesn't leak connections. WorkerHost.worker is wired by BullExplorer
  // at runtime; in a unit test we stub the getter and assert close() is invoked.
  describe('onModuleDestroy (H3)', () => {
    it('closes the underlying BullMQ worker', async () => {
      const close = jest.fn().mockResolvedValue(undefined);
      Object.defineProperty(worker, 'worker', {
        get: () => ({ close }),
        configurable: true,
      });

      await worker.onModuleDestroy();

      expect(close).toHaveBeenCalledTimes(1);
    });

    it('has nothing to close when the boot failed before the start (eval-svc-005-01)', async () => {
      await expect(worker.onModuleDestroy()).resolves.toBeUndefined();
    });
  });

  // RES-EVAL-1: the worker's underlying BullMQ Worker re-emits its ioredis
  // connection's 'error' event as its own 'error' event. Without a listener,
  // Node's EventEmitter contract throws synchronously on an unlistened
  // 'error' — @OnWorkerEvent('error') / onWorkerError is the fix; this pins
  // that the handler exists, doesn't throw, and logs.
  describe('onWorkerError (RES-EVAL-1)', () => {
    it('does not throw and logs via the sampled error logger', () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      expect(() =>
        worker.onWorkerError(new Error('ECONNREFUSED')),
      ).not.toThrow();

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain('ECONNREFUSED');
    });

    it('control case: an unlistened EventEmitter (the shape of a BullMQ Worker) throws on emit — why onWorkerError must exist', () => {
      const bareEmitter = new EventEmitter();
      expect(() => bareEmitter.emit('error', new Error('boom'))).toThrow();
    });
  });

  describe('attachment resolution', () => {
    const ATT_1 = '01900000-0000-7000-8000-000000000001';
    const ATT_2 = '01900000-0000-7000-8000-000000000002';

    it('resolves attachment bytes in snapshot order and passes images to driver.invoke', async () => {
      const attachmentsRepo = {
        find: jest.fn().mockResolvedValue([
          {
            id: ATT_2,
            mimeType: 'image/jpeg',
            data: Buffer.from('second'),
          },
          {
            id: ATT_1,
            mimeType: 'image/png',
            data: Buffer.from('first'),
          },
        ]),
      };
      const workerWithAttachments = new EvalCellWorkerBase(
        cellsRepo as never,
        runsRepo as never,
        evaluator as never,
        costCalc as never,
        driverRegistry,
        sseEventBus as never,
        queueService as never,
        settingsService as never,
        rateLimiter,
        attachmentsRepo as never,
      );

      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne.mockResolvedValue(
        makeRun({
          testCaseSnapshot: {
            evalType: EvalTypeENUM.JSON_EXACT,
            expectedJson: { amount: 2400 },
            evalPrompt: null,
            systemPrompt: 'sys',
            userPrompt: 'identify',
            inputData: '',
            attachments: [
              { id: ATT_1, sha256: 'a'.repeat(64), mimeType: 'image/png' },
              { id: ATT_2, sha256: 'b'.repeat(64), mimeType: 'image/jpeg' },
            ],
          },
        }),
      );
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: '{"amount":2400}',
        tokens: { in: 100, out: 10 },
      });

      await workerWithAttachments.process({
        data: { cellId: 'cell-1', runId: 'run-1', attempt: 0 },
      } as never);

      expect(attachmentsRepo.find).toHaveBeenCalledTimes(1);
      expect(mockDriver.invocations).toHaveLength(1);
      expect(mockDriver.invocations[0].images).toEqual([
        {
          mimeType: 'image/png',
          dataBase64: Buffer.from('first').toString('base64'),
        },
        {
          mimeType: 'image/jpeg',
          dataBase64: Buffer.from('second').toString('base64'),
        },
      ]);
    });

    it('fails cell cleanly as ATTACHMENT_NOT_FOUND without calling driver when missing', async () => {
      const attachmentsRepo = {
        find: jest.fn().mockResolvedValue([]),
      };
      const workerWithAttachments = new EvalCellWorkerBase(
        cellsRepo as never,
        runsRepo as never,
        evaluator as never,
        costCalc as never,
        driverRegistry,
        sseEventBus as never,
        queueService as never,
        settingsService as never,
        rateLimiter,
        attachmentsRepo as never,
      );

      cellsRepo.findOne.mockResolvedValue(makeCell());
      runsRepo.findOne.mockResolvedValue(
        makeRun({
          testCaseSnapshot: {
            evalType: EvalTypeENUM.JSON_EXACT,
            expectedJson: { amount: 2400 },
            evalPrompt: null,
            systemPrompt: 'sys',
            userPrompt: 'identify',
            inputData: '',
            attachments: [
              { id: ATT_1, sha256: 'a'.repeat(64), mimeType: 'image/png' },
            ],
          },
        }),
      );

      await workerWithAttachments.process({
        data: { cellId: 'cell-1', runId: 'run-1', attempt: 0 },
      } as never);

      expect(mockDriver.invocations).toHaveLength(0);
      expect(cellsRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cell-1' }),
        expect.objectContaining({
          status: EvalRunCellStatusENUM.ERRORED,
          errorCode: 'ATTACHMENT_NOT_FOUND',
          errorMessage: `Attachment ${ATT_1} not found`,
        }),
      );
      expect(sseEventBus.publish).toHaveBeenCalledWith('run-1', {
        type: 'cell.completed',
        data: {
          cellId: 'cell-1',
          status: EvalRunCellStatusENUM.ERRORED,
          passedDelta: 0,
          failedDelta: 0,
          erroredDelta: 1,
          costDelta: 0,
        },
      });
    });
  });
});
