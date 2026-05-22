import { Injectable, Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { EvalTypeENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-type.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-cell-status.enum';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity';
import { RunEntity } from '../runs/entities/run.entity';
import { EvaluatorService } from '../evaluator/evaluator.service';
import { LocalCostCalculator } from '../costCalculator/local-cost-calculator';
import { DriverRegistry } from '../llmMcpClient/drivers';
import { DriverError } from '../llmMcpClient/errors';
import { SseEventBus } from '../sse/sse-event-bus';
import {
  EvalCellQueueService,
  CellJobPayload,
  EVAL_CELL_QUEUE,
} from './eval-cell-queue.service';

interface TestCaseSnapshot {
  evalType: EvalTypeENUM;
  expectedJson: unknown;
  evalPrompt: string | null;
  systemPrompt: string;
  userPrompt: string;
  inputData: string;
}

@Processor(EVAL_CELL_QUEUE)
@Injectable()
export class EvalCellWorker extends WorkerHost {
  private readonly log = new Logger(EvalCellWorker.name);

  constructor(
    @InjectRepository(RunCellEntity)
    private readonly cells: Repository<RunCellEntity>,
    @InjectRepository(RunEntity)
    private readonly runs: Repository<RunEntity>,
    private readonly evaluator: EvaluatorService,
    private readonly costCalc: LocalCostCalculator,
    private readonly driverRegistry: DriverRegistry,
    private readonly sseEventBus: SseEventBus,
    private readonly queueService: EvalCellQueueService,
  ) {
    super();
  }

  async process(job: Job<CellJobPayload>): Promise<void> {
    const { cellId, runId } = job.data;
    this.log.log('Processing eval:cell job', { cellId, runId });

    // 1. Load cell + parent run
    const cell = await this.cells.findOne({ where: { id: cellId } });
    if (!cell) {
      this.log.warn('Cell not found, skipping', { cellId });
      return;
    }
    const run = await this.runs.findOne({ where: { id: runId } });
    if (!run) {
      this.log.warn('Run not found, skipping', { runId });
      return;
    }

    const snapshot = run.testCaseSnapshot as TestCaseSnapshot;

    // Mark cell as RUNNING and run as RUNNING
    await this.cells.update(cellId, { status: EvalRunCellStatusENUM.RUNNING });
    await this.runs.update(runId, {
      status: 'RUNNING' as never,
      startedAt: new Date(),
    });
    this.sseEventBus.publish(runId, {
      type: 'cell.status',
      data: { cellId, status: EvalRunCellStatusENUM.RUNNING },
    });

    try {
      // 2. Invoke model under test
      const driver = this.driverRegistry.get(cell.provider);
      const apiKey = this.getApiKey(cell.provider);

      const startMs = Date.now();
      const result = await driver.invoke({
        systemPrompt: snapshot.systemPrompt,
        userPrompt: `${snapshot.userPrompt}\n\nInput Data:\n${snapshot.inputData}`,
        tools: [],
        modelId: cell.modelId,
        timeoutMs: 60_000,
        forceToolUse: 'AUTO',
        abortSignal: new AbortController().signal,
        apiKey,
        baseUrl:
          cell.provider === EvalProviderENUM.OLLAMA
            ? (process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434')
            : undefined,
      });
      const latencyMs = Date.now() - startMs;

      const capturedOutput = result.textContent ?? null;

      // 3. Parse output as JSON if evalType != AGENT
      let capturedJson: unknown = null;
      let parseError: string | null = null;
      if (snapshot.evalType !== EvalTypeENUM.AGENT) {
        try {
          capturedJson = JSON.parse(capturedOutput ?? '');
        } catch {
          parseError = 'MODEL_OUTPUT_INVALID_JSON';
        }
      }

      // 4. Evaluate
      let status: EvalRunCellStatusENUM;
      let judgeVerdict: unknown = null;
      let diffSummary: unknown = null;
      let errorCode: string | null = parseError;

      if (parseError) {
        status = EvalRunCellStatusENUM.FAILED;
      } else {
        const evalResult = await this.evaluator.evaluate({
          evalType: snapshot.evalType,
          expectedJson: snapshot.expectedJson,
          evalPrompt: snapshot.evalPrompt,
          capturedJson,
          capturedOutput,
        });
        status = evalResult.status;
        judgeVerdict = evalResult.judgeVerdict;
        diffSummary = evalResult.diffSummary;
        errorCode = evalResult.errorCode;
      }

      // 5. Compute cost
      let costUsd: number | null = null;
      try {
        costUsd = await this.costCalc.calculateCost({
          provider: cell.provider,
          modelId: cell.modelId,
          tokens: {
            in: result.tokens.in,
            out: result.tokens.out,
          },
        });
      } catch {
        errorCode = errorCode ?? 'COST_CALC_UNAVAILABLE';
      }

      // 6. Persist cell
      await this.cells.update(cellId, {
        status,
        capturedOutput,
        capturedJson: capturedJson as never,
        judgeVerdict: judgeVerdict as never,
        diffSummary: diffSummary as never,
        tokensIn: result.tokens.in,
        tokensOut: result.tokens.out,
        latencyMs,
        costUsd,
        errorCode,
        completedAt: new Date(),
      });

      // Atomically increment run counters
      const passedDelta = status === EvalRunCellStatusENUM.PASSED ? 1 : 0;
      const failedDelta = status === EvalRunCellStatusENUM.FAILED ? 1 : 0;
      const costDelta = costUsd ?? 0;

      await this.runs.query(
        `UPDATE runs SET
          "completedCells" = "completedCells" + 1,
          "passedCells" = "passedCells" + $1,
          "failedCells" = "failedCells" + $2,
          "totalCostUsd" = "totalCostUsd" + $3
        WHERE id = $4`,
        [passedDelta, failedDelta, costDelta, runId],
      );

      // 7. Emit SSE event
      this.sseEventBus.publish(runId, {
        type: 'cell.completed',
        data: {
          cellId,
          status,
          passedDelta,
          failedDelta,
          erroredDelta: 0,
          costDelta,
        },
      });

      // 8. Check if run is complete
      const updatedRun = await this.runs.findOne({ where: { id: runId } });
      if (
        updatedRun &&
        updatedRun.completedCells + 1 >= updatedRun.totalCells
      ) {
        await this.queueService.enqueueRunFinalize({ runId });
      }
    } catch (e) {
      const errorCode = e instanceof DriverError ? e.code : 'UNKNOWN_ERROR';
      const errorMessage = (e as Error).message;

      await this.cells.update(cellId, {
        status: EvalRunCellStatusENUM.ERRORED,
        errorCode,
        errorMessage,
        completedAt: new Date(),
      });

      await this.runs.query(
        `UPDATE runs SET
          "completedCells" = "completedCells" + 1,
          "erroredCells" = "erroredCells" + 1
        WHERE id = $1`,
        [runId],
      );

      this.sseEventBus.publish(runId, {
        type: 'cell.completed',
        data: {
          cellId,
          status: EvalRunCellStatusENUM.ERRORED,
          passedDelta: 0,
          failedDelta: 0,
          erroredDelta: 1,
          costDelta: 0,
        },
      });

      const updatedRun = await this.runs.findOne({ where: { id: runId } });
      if (
        updatedRun &&
        updatedRun.completedCells + 1 >= updatedRun.totalCells
      ) {
        await this.queueService.enqueueRunFinalize({ runId });
      }

      // Re-throw so BullMQ retries (unless auth fail or json parse fail)
      if (errorCode !== 'PROVIDER_AUTH_FAIL') {
        throw e;
      }
    }
  }

  private getApiKey(provider: EvalProviderENUM): string | undefined {
    switch (provider) {
      case EvalProviderENUM.ANTHROPIC:
        return process.env.ANTHROPIC_API_KEY;
      case EvalProviderENUM.OPENAI:
        return process.env.OPENAI_API_KEY;
      case EvalProviderENUM.GEMINI:
        return process.env.GEMINI_API_KEY;
      case EvalProviderENUM.OLLAMA:
        return undefined;
    }
  }
}
