import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity.js';
import { z } from 'zod';
import { EvalTypeENUM } from '@kineticflux/shared-dto/enums/eval-type.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-cell-status.enum';
import { EvalRunStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-status.enum';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity.js';
import { RunEntity } from '../runs/entities/run.entity.js';
import { EvaluatorService } from '../evaluator/evaluator.service.js';
import { isTextEval } from '../evaluator/eval-type.util.js';
import type { CostCalculator } from '../costCalculator/cost-calculator.interface.js';
import { COST_CALCULATOR_TOKEN } from '../costCalculator/cost-calculator.module.js';
import { DriverRegistry } from '../llmMcpClient/drivers/index.js';
import { DriverError } from '../llmMcpClient/errors.js';
import { SseEventBus } from '../sse/sse-event-bus.js';
import { SSE_EVENT } from '../sse/sse-event-names.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import { apiKeyForProvider } from '@kineticflux/shared-dto/eval/eval-settings.dto';
import {
  EvalCellQueueService,
  CellJobPayload,
  CELL_ADD_OPTIONS,
  EVAL_CELL_QUEUE_ANTHROPIC,
  EVAL_CELL_QUEUE_OPENAI,
  EVAL_CELL_QUEUE_GEMINI,
  EVAL_CELL_QUEUE_OLLAMA,
} from './eval-cell-queue.service.js';
import { EVAL_CELL_TIMEOUT_MS } from '../llmMcpClient/cell-timeout.js';
import { ProviderRateLimiter } from '../rateLimiter/provider-rate-limiter.js';

// Retriable error codes per spec §13.1.
// PROVIDER_AUTH_FAIL is NOT retriable — it short-circuits the slice instead.
const RETRIABLE_CODES = new Set([
  'PROVIDER_RATE_LIMIT',
  'PROVIDER_TIMEOUT',
  'PROVIDER_5XX',
  'CONNECTION_REFUSED',
  'MCP_SESSION_LOST',
]);

// M7: Zod schema for the run's testCaseSnapshot jsonb. Validated at the worker
// boundary (was an unchecked `as TestCaseSnapshot`) so shape drift surfaces as
// a loud error code instead of the worker sending garbage to the model.
const TestCaseSnapshotSchema = z.object({
  evalType: z.nativeEnum(EvalTypeENUM),
  expectedJson: z.unknown(),
  // H15: gold text reference for TEXT_CLOSE. Older snapshots predate the column,
  // so accept missing/null and default to null.
  expectedText: z.string().nullable().optional().default(null),
  evalPrompt: z.string().nullable(),
  systemPrompt: z.string(),
  userPrompt: z.string(),
  inputData: z.string(),
});
type TestCaseSnapshot = z.infer<typeof TestCaseSnapshotSchema>;

/**
 * Core worker logic shared by all four provider-specific workers.
 * Split into per-provider classes so each sub-queue gets its own BullMQ
 * limiter config (spec §10: Anthropic/OpenAI 50/min, Gemini 60/min, Ollama
 * unlimited). All four classes extend this base and forward to process().
 */
export class EvalCellWorkerBase extends WorkerHost implements OnModuleDestroy {
  protected readonly log = new Logger(EvalCellWorkerBase.name);

  constructor(
    protected readonly cells: Repository<RunCellEntity>,
    protected readonly runs: Repository<RunEntity>,
    protected readonly evaluator: EvaluatorService,
    protected readonly costCalc: CostCalculator,
    protected readonly driverRegistry: DriverRegistry,
    protected readonly sseEventBus: SseEventBus,
    protected readonly queueService: EvalCellQueueService,
    protected readonly settingsService: EvalSettingsService,
    protected readonly rateLimiter: ProviderRateLimiter,
  ) {
    super();
  }

  /**
   * H3: explicitly close the BullMQ worker on module destroy. @nestjs/bullmq's
   * BullExplorer also closes workers via onApplicationShutdown once H1's
   * enableShutdownHooks() is on, but closing here too is defense-in-depth (and
   * unit-testable) so the worker's Redis connection is drained on any teardown
   * path — not just a full app shutdown.
   */
  async onModuleDestroy(): Promise<void> {
    await this.worker.close();
  }

  async process(job: Job<CellJobPayload>): Promise<void> {
    const { cellId, runId } = job.data;
    this.log.log('Processing eval-cell job', { cellId, runId });

    // 1. Load cell + parent run
    const cell = await this.cells.findOne({ where: { id: cellId } });
    if (!cell) {
      this.log.warn('Cell not found, skipping', { cellId });
      return;
    }

    // Guard: if a sibling auth-fail already marked this cell ERRORED, skip.
    // (Spec §13.1 — short-circuit means sibling cells get marked terminal before
    // their job fires; when the job eventually runs, bail out early.)
    const terminalStatuses: EvalRunCellStatusENUM[] = [
      EvalRunCellStatusENUM.PASSED,
      EvalRunCellStatusENUM.FAILED,
      EvalRunCellStatusENUM.ERRORED,
    ];
    if (terminalStatuses.includes(cell.status)) {
      this.log.log('Cell already in terminal status, skipping', {
        cellId,
        status: cell.status,
      });
      return;
    }

    const run = await this.runs.findOne({ where: { id: runId } });
    if (!run) {
      this.log.warn('Run not found, skipping', { runId });
      return;
    }

    // M7: validate the snapshot shape rather than blindly casting. A drifted
    // snapshot fails fast (cell ERRORED) instead of sending garbage to the model.
    const snapshotParse = TestCaseSnapshotSchema.safeParse(
      run.testCaseSnapshot,
    );
    if (!snapshotParse.success) {
      this.log.error('Invalid testCaseSnapshot, erroring cell', {
        cellId,
        runId,
        issues: snapshotParse.error.issues,
      });
      // M2: status-gated terminal write + counter increment (see markCellTerminal).
      const transitioned = await this.markCellTerminal(cellId, {
        status: EvalRunCellStatusENUM.ERRORED,
        errorCode: 'INVALID_SNAPSHOT',
        errorMessage: 'run.testCaseSnapshot failed schema validation',
        completedAt: new Date(),
      });
      if (transitioned) {
        await this.runs.query(
          `UPDATE runs SET
            "completedCells" = "completedCells" + 1,
            "erroredCells" = "erroredCells" + 1
          WHERE id = $1`,
          [runId],
        );
        this.sseEventBus.publish(runId, {
          type: SSE_EVENT.CELL_COMPLETED,
          data: {
            cellId,
            status: EvalRunCellStatusENUM.ERRORED,
            passedDelta: 0,
            failedDelta: 0,
            erroredDelta: 1,
            costDelta: 0,
          },
        });
      }
      if (await this.isRunTerminal(runId)) {
        await this.queueService.enqueueRunFinalize({ runId });
      }
      return;
    }
    const snapshot: TestCaseSnapshot = snapshotParse.data;

    // EVALSVC-PERF-003: gate the RUNNING transition on the CURRENT DB status
    // (re-checked here, not the possibly-stale `cell` read at the top of this
    // method) rather than an unconditional update-by-id. Between that read
    // and this write, a sibling cell's PROVIDER_AUTH_FAIL can short-circuit
    // this exact cell to ERRORED via shortCircuitSlice's bulk UPDATE — an
    // unconditional write here would resurrect it back to RUNNING, let the
    // LLM call the short-circuit existed to prevent fire anyway, and then
    // double-count via markCellTerminal (whose gate includes RUNNING).
    // IN (PENDING, RUNNING) — not PENDING-only — because a BullMQ retry of a
    // retriable error re-enters this method with the cell already RUNNING
    // (BUG-002 keeps it non-terminal across retries); that write must still
    // succeed as a no-op-equivalent reaffirmation, not be mistaken for a
    // short-circuit.
    const runningUpdate = await this.cells.update(
      {
        id: cellId,
        status: In([
          EvalRunCellStatusENUM.PENDING,
          EvalRunCellStatusENUM.RUNNING,
        ]),
      },
      { status: EvalRunCellStatusENUM.RUNNING },
    );
    if ((runningUpdate.affected ?? 0) === 0) {
      this.log.log(
        'Cell was concurrently short-circuited before it could start, skipping',
        { cellId, runId },
      );
      return;
    }

    // EVALSVC-BUG-017 / PERF-010: first-writer-wins startedAt. The old
    // unconditional `runs.update(runId, { status: RUNNING, startedAt: now })`
    // ran on EVERY cell job, so a multi-cell run recorded the LAST cell's start
    // time (under-reporting wall-clock duration) and rewrote the hot run row N
    // times. COALESCE preserves the first non-null startedAt; the status guard
    // makes the write a no-op once the run is terminal (never resurrects a
    // COMPLETED/FAILED/ABORTED run back to RUNNING).
    await this.runs.query(
      `UPDATE runs
         SET status = $2::eval_run_status_enum,
             "startedAt" = COALESCE("startedAt", $3)
       WHERE id = $1
         AND status IN (
           'PENDING'::eval_run_status_enum,
           'RUNNING'::eval_run_status_enum
         )`,
      [runId, EvalRunStatusENUM.RUNNING, new Date()],
    );
    this.sseEventBus.publish(runId, {
      type: SSE_EVENT.CELL_STATUS,
      data: { cellId, status: EvalRunCellStatusENUM.RUNNING },
    });

    try {
      // 2. Invoke model under test
      const driver = this.driverRegistry.get(cell.provider);
      // EVALSVC-XUX-003: `resolved` carries decrypted provider API keys —
      // never log it (or a caught error's `cause`) raw; see the warning on
      // EvalSettingsService.getResolved().
      const resolved = await this.settingsService.getResolved();
      const apiKey = apiKeyForProvider(resolved, cell.provider) ?? undefined;
      const baseUrl =
        cell.provider === EvalProviderENUM.OLLAMA
          ? (resolved.ollamaBaseUrl ?? 'http://localhost:11434')
          : undefined;

      // EVALSVC-PERF-001: acquire a slot from the SAME shared budget
      // JudgeService.judge() consumes from, so real provider request volume
      // (model call + any judge call this cell also triggers) never exceeds
      // the configured per-provider cap. Additive to (not a replacement for)
      // the BullMQ queue's own job-start limiter above.
      await this.rateLimiter.acquire(cell.provider);

      const startMs = Date.now();
      const result = await driver.invoke({
        systemPrompt: snapshot.systemPrompt,
        userPrompt: `${snapshot.userPrompt}\n\nInput Data:\n${snapshot.inputData}`,
        tools: [],
        modelId: cell.modelId,
        // eval-svc-8: env-configurable timeout shared with CellLoop.
        // Override via EVAL_CELL_TIMEOUT_MS (default 60s).
        timeoutMs: EVAL_CELL_TIMEOUT_MS,
        forceToolUse: 'AUTO',
        // N9: the wall-clock timeout (via effectiveSignal in the driver) is the
        // cancellation source here; omit the decorative abortSignal.
        apiKey,
        baseUrl,
      });
      const latencyMs = Date.now() - startMs;

      const capturedOutput = result.textContent ?? null;

      // 3. Parse output as JSON for JSON eval types. Text evals (RUBRIC,
      // TEXT_CLOSE) grade the raw output, so skip JSON parsing for them.
      let capturedJson: unknown = null;
      let parseError: string | null = null;
      if (!isTextEval(snapshot.evalType)) {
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
          expectedText: snapshot.expectedText,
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
      // EVALSVC-BUG-018: the CostCalculator contract says a RESOLVED null (an
      // unknown provider/model rate) must also persist costUsd=NULL WITH
      // errorCode COST_CALC_UNAVAILABLE — previously only the throw branch above
      // set it, so a resolved null slipped through with no per-cell signal and
      // silently under-counted run totalCostUsd. Ollama is local/free (rateFor
      // returns an explicit $0, never null), so exclude it defensively.
      if (costUsd === null && cell.provider !== EvalProviderENUM.OLLAMA) {
        errorCode = errorCode ?? 'COST_CALC_UNAVAILABLE';
      }

      // 6. Persist cell.
      // M2: gate on the actual non-terminal→terminal transition. The cell
      // update only fires WHERE status IN (PENDING, RUNNING); `affected` tells us
      // whether THIS process() call is the one that transitioned the cell. The
      // run-counter increment + SSE then run only when affected, so a BullMQ
      // retry or a post-increment failure on a re-run can't double-count.
      const transitioned = await this.markCellTerminal(cellId, {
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

      const passedDelta = status === EvalRunCellStatusENUM.PASSED ? 1 : 0;
      const failedDelta = status === EvalRunCellStatusENUM.FAILED ? 1 : 0;
      // EVALSVC-BUG-003: the evaluator can now return ERRORED (a JUDGE_UNAVAILABLE
      // infrastructure error, not a genuine model failure) from this success path
      // — count it against erroredCells, not passedCells/failedCells.
      const erroredDelta = status === EvalRunCellStatusENUM.ERRORED ? 1 : 0;
      const costDelta = costUsd ?? 0;

      if (transitioned) {
        // Atomically increment run counters
        await this.runs.query(
          `UPDATE runs SET
            "completedCells" = "completedCells" + 1,
            "passedCells" = "passedCells" + $1,
            "failedCells" = "failedCells" + $2,
            "erroredCells" = "erroredCells" + $3,
            "totalCostUsd" = "totalCostUsd" + $4
          WHERE id = $5`,
          [passedDelta, failedDelta, erroredDelta, costDelta, runId],
        );

        // 7. Emit SSE event
        this.sseEventBus.publish(runId, {
          type: SSE_EVENT.CELL_COMPLETED,
          data: {
            cellId,
            status,
            passedDelta,
            failedDelta,
            erroredDelta,
            costDelta,
          },
        });
      }

      // 8. Check if run is complete.
      // Query run_cells directly rather than trusting `runs.completedCells`.
      // The cached counter is unreliable across per-cell rerun: resetForRerun()
      // zeros it, but only the re-enqueued cell increments it back — leaving
      // N-1 cells in their previous terminal state without their counts being
      // re-included. The cells table is the source of truth.
      if (await this.isRunTerminal(runId)) {
        await this.queueService.enqueueRunFinalize({ runId });
      }
    } catch (e) {
      const errorCode = e instanceof DriverError ? e.code : 'UNKNOWN_ERROR';
      const errorMessage = (e as Error).message;
      const isRetriable = RETRIABLE_CODES.has(errorCode);

      // EVALSVC-BUG-002: mirror BullMQ's own Job#shouldRetryJob check
      // (attemptsMade + 1 < opts.attempts) so our terminal-write decision
      // always agrees with whether BullMQ is actually about to retry. While
      // attempts remain, leave the cell (and run) in their current
      // non-terminal RUNNING state and re-throw — marking the cell terminal
      // here would trip the terminal-status guard at the top of process()
      // on the retried attempt (lines 112-123) and turn the retry into a
      // silent no-op, which made the attempts/backoff config dead code.
      const maxAttempts = job.opts?.attempts ?? CELL_ADD_OPTIONS.attempts;
      const attemptsRemain = (job.attemptsMade ?? 0) + 1 < maxAttempts;

      if (isRetriable && attemptsRemain) {
        this.log.warn('Retriable driver error, deferring to BullMQ retry', {
          cellId,
          runId,
          errorCode,
          attemptsMade: job.attemptsMade,
          maxAttempts,
        });
        throw e;
      }

      // Non-retriable, or retriable with no attempts left: this IS the
      // cell's terminal outcome.
      //
      // M2: same status-transition gate as the success path. If the success
      // path already marked this cell terminal and then threw (e.g. SSE publish
      // failed), the cell is no longer PENDING/RUNNING, `affected` is 0, and we
      // skip the second counter increment — closing the double-count window.
      const transitioned = await this.markCellTerminal(cellId, {
        status: EvalRunCellStatusENUM.ERRORED,
        errorCode,
        errorMessage,
        completedAt: new Date(),
      });

      if (transitioned) {
        await this.runs.query(
          `UPDATE runs SET
            "completedCells" = "completedCells" + 1,
            "erroredCells" = "erroredCells" + 1
          WHERE id = $1`,
          [runId],
        );

        this.sseEventBus.publish(runId, {
          type: SSE_EVENT.CELL_COMPLETED,
          data: {
            cellId,
            status: EvalRunCellStatusENUM.ERRORED,
            passedDelta: 0,
            failedDelta: 0,
            erroredDelta: 1,
            costDelta: 0,
          },
        });
      }

      // Issue 8: PROVIDER_AUTH_FAIL short-circuits entire (provider, modelId) slice.
      // Mark all sibling PENDING/RUNNING cells with the same provider+model as ERRORED
      // so they don't needlessly consume queue capacity or fire LLM calls.
      // shortCircuitSlice returns true if it already enqueued the finalize job (i.e.
      // its own counter increments tipped completedCells >= totalCells). We must NOT
      // re-check the finalize gate below in that case — doing so would double-enqueue
      // and produce two finalize jobs for the same run (H2 fix).
      let sliceEnqueuedFinalize = false;
      if (errorCode === 'PROVIDER_AUTH_FAIL') {
        sliceEnqueuedFinalize = await this.shortCircuitSlice(
          runId,
          cell.provider,
          cell.modelId,
          cellId,
        );
      }

      // Re-check finalize gate after the current cell's counter update, but only
      // if the short-circuit path didn't already enqueue it.
      if (!sliceEnqueuedFinalize && (await this.isRunTerminal(runId))) {
        await this.queueService.enqueueRunFinalize({ runId });
      }

      // Reaching here means attempts are exhausted (or the error was never
      // retriable), and the cell's terminal ERRORED status is already
      // persisted above. Re-throw retriable codes anyway so BullMQ's own
      // shouldRetryJob (which independently re-derives "no attempts left"
      // from the same job.attemptsMade/opts.attempts) moves the job to
      // `failed` instead of `completed`, matching the cell's real outcome.
      if (isRetriable) {
        throw e;
      }
    }
  }

  /**
   * Marks all PENDING/RUNNING cells in the same (runId, provider, modelId) slice
   * as ERRORED (except the already-failed cellId) and increments run counters.
   * Emits SSE cell.completed events for each. Checks finalize gate at the end.
   * Spec §13.1 — "short-circuits all cells in same (provider, modelId) slice".
   *
   * Returns true if this method enqueued the finalize job (so the caller can
   * skip its own finalize re-check and avoid double-enqueueing — H2 fix).
   *
   * eval-svc-9 — atomicity fix: replaced the old find()+per-sibling-update loop
   * with a single bulk UPDATE ... WHERE status IN ('PENDING','RUNNING') RETURNING id.
   * This closes the TOCTOU window (a sibling that transitions PENDING→RUNNING
   * between find and update was previously missed). The counter bump is a single
   * UPDATE +N rather than N individual +1 increments. SSE is emitted for each
   * returned id. The markCellTerminal guard in the main process path still
   * prevents double-counting if a sibling was already marked before this UPDATE lands.
   */
  private async shortCircuitSlice(
    runId: string,
    provider: EvalProviderENUM,
    modelId: string,
    excludeCellId: string,
  ): Promise<boolean> {
    const now = new Date();
    const rows: Array<{ id: string }> = await this.cells.query(
      `UPDATE run_cells SET
         status = 'ERRORED'::eval_run_cell_status_enum,
         "errorCode" = 'PROVIDER_AUTH_FAIL',
         "errorMessage" = 'Provider auth failed; sibling cell short-circuited the slice.',
         "completedAt" = $1
       WHERE "runId" = $2
         AND provider = $3::eval_provider_enum
         AND "modelId" = $4
         AND status IN ('PENDING','RUNNING')
         AND id != $5
       RETURNING id`,
      [now, runId, provider, modelId, excludeCellId],
    );

    if (rows.length === 0) return false;

    // One counter bump for all siblings at once.
    await this.runs.query(
      `UPDATE runs SET
         "completedCells" = "completedCells" + $1,
         "erroredCells"   = "erroredCells"   + $1
       WHERE id = $2`,
      [rows.length, runId],
    );

    // Emit SSE for each transitioned sibling.
    for (const { id: cellId } of rows) {
      this.sseEventBus.publish(runId, {
        type: SSE_EVENT.CELL_COMPLETED,
        data: {
          cellId,
          status: EvalRunCellStatusENUM.ERRORED,
          passedDelta: 0,
          failedDelta: 0,
          erroredDelta: 1,
          costDelta: 0,
        },
      });
    }

    // Re-check finalize gate once after all siblings are marked.
    if (await this.isRunTerminal(runId)) {
      await this.queueService.enqueueRunFinalize({ runId });
      return true;
    }
    return false;
  }

  /**
   * Returns true when every cell in the run is in a terminal status
   * (PASSED/FAILED/ERRORED). Source of truth is `run_cells`, not the cached
   * counters on `runs` — `resetForRerun()` zeros those counters but doesn't
   * touch sibling cells, so a counter-based gate would never refire after a
   * per-cell rerun on a multi-cell run.
   */
  private async isRunTerminal(runId: string): Promise<boolean> {
    const run = await this.runs.findOne({ where: { id: runId } });
    if (!run) return false;
    const terminalCount = await this.cells.count({
      where: {
        runId,
        status: In([
          EvalRunCellStatusENUM.PASSED,
          EvalRunCellStatusENUM.FAILED,
          EvalRunCellStatusENUM.ERRORED,
        ]),
      },
    });
    return terminalCount >= run.totalCells;
  }

  /**
   * M2: write the cell's terminal status + result fields ONLY if the cell is
   * still PENDING or RUNNING (i.e. this process() call is the one performing the
   * non-terminal→terminal transition). Returns true iff a row was actually
   * updated. Callers gate the run-counter increment and the cell.completed SSE
   * on the return value, so neither a BullMQ retry nor a post-increment failure
   * (success path increments, then throws, catch path re-marks) can double-count.
   */
  private async markCellTerminal(
    cellId: string,
    fields: QueryDeepPartialEntity<RunCellEntity>,
  ): Promise<boolean> {
    const res = await this.cells.update(
      {
        id: cellId,
        status: In([
          EvalRunCellStatusENUM.PENDING,
          EvalRunCellStatusENUM.RUNNING,
        ]),
      },
      fields,
    );
    return (res.affected ?? 0) > 0;
  }
}

// Shared concurrency derived from EVAL_CELL_CONCURRENCY env (spec §10/§15).
// Guard non-finite / non-positive values (mirrors cell-timeout.ts) so a typo
// like `EVAL_CELL_CONCURRENCY=four` falls back to 4 instead of feeding NaN into
// every @Processor concurrency option.
const CELL_CONCURRENCY = (() => {
  const n = Number(process.env.EVAL_CELL_CONCURRENCY ?? 4);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 4;
})();

/**
 * Per-provider worker subclasses.
 * Each binds to its own sub-queue while sharing logic from EvalCellWorkerBase.
 *
 * Per-provider rate limits (spec §10) are enforced via the BullMQ worker-side
 * `limiter` option (second arg of @Processor). In BullMQ v5 OSS, `limiter` is
 * a WorkerOptions field, not a QueueOptions field.
 *
 *   Anthropic: 50 req/min
 *   OpenAI:    50 req/min
 *   Gemini:    60 req/min
 *   Ollama:    unlimited (local service)
 */
@Processor(EVAL_CELL_QUEUE_ANTHROPIC, {
  concurrency: CELL_CONCURRENCY,
  limiter: { max: 50, duration: 60_000 },
})
@Injectable()
export class EvalCellAnthropicWorker extends EvalCellWorkerBase {
  constructor(
    @InjectRepository(RunCellEntity) cells: Repository<RunCellEntity>,
    @InjectRepository(RunEntity) runs: Repository<RunEntity>,
    evaluator: EvaluatorService,
    @Inject(COST_CALCULATOR_TOKEN) costCalc: CostCalculator,
    driverRegistry: DriverRegistry,
    sseEventBus: SseEventBus,
    queueService: EvalCellQueueService,
    settingsService: EvalSettingsService,
    rateLimiter: ProviderRateLimiter,
  ) {
    super(
      cells,
      runs,
      evaluator,
      costCalc,
      driverRegistry,
      sseEventBus,
      queueService,
      settingsService,
      rateLimiter,
    );
  }
}

@Processor(EVAL_CELL_QUEUE_OPENAI, {
  concurrency: CELL_CONCURRENCY,
  limiter: { max: 50, duration: 60_000 },
})
@Injectable()
export class EvalCellOpenAIWorker extends EvalCellWorkerBase {
  constructor(
    @InjectRepository(RunCellEntity) cells: Repository<RunCellEntity>,
    @InjectRepository(RunEntity) runs: Repository<RunEntity>,
    evaluator: EvaluatorService,
    @Inject(COST_CALCULATOR_TOKEN) costCalc: CostCalculator,
    driverRegistry: DriverRegistry,
    sseEventBus: SseEventBus,
    queueService: EvalCellQueueService,
    settingsService: EvalSettingsService,
    rateLimiter: ProviderRateLimiter,
  ) {
    super(
      cells,
      runs,
      evaluator,
      costCalc,
      driverRegistry,
      sseEventBus,
      queueService,
      settingsService,
      rateLimiter,
    );
  }
}

@Processor(EVAL_CELL_QUEUE_GEMINI, {
  concurrency: CELL_CONCURRENCY,
  limiter: { max: 60, duration: 60_000 },
})
@Injectable()
export class EvalCellGeminiWorker extends EvalCellWorkerBase {
  constructor(
    @InjectRepository(RunCellEntity) cells: Repository<RunCellEntity>,
    @InjectRepository(RunEntity) runs: Repository<RunEntity>,
    evaluator: EvaluatorService,
    @Inject(COST_CALCULATOR_TOKEN) costCalc: CostCalculator,
    driverRegistry: DriverRegistry,
    sseEventBus: SseEventBus,
    queueService: EvalCellQueueService,
    settingsService: EvalSettingsService,
    rateLimiter: ProviderRateLimiter,
  ) {
    super(
      cells,
      runs,
      evaluator,
      costCalc,
      driverRegistry,
      sseEventBus,
      queueService,
      settingsService,
      rateLimiter,
    );
  }
}

@Processor(EVAL_CELL_QUEUE_OLLAMA, {
  concurrency: CELL_CONCURRENCY,
  // No limiter — Ollama is a local service (spec §10: "Ollama unlimited").
})
@Injectable()
export class EvalCellOllamaWorker extends EvalCellWorkerBase {
  constructor(
    @InjectRepository(RunCellEntity) cells: Repository<RunCellEntity>,
    @InjectRepository(RunEntity) runs: Repository<RunEntity>,
    evaluator: EvaluatorService,
    @Inject(COST_CALCULATOR_TOKEN) costCalc: CostCalculator,
    driverRegistry: DriverRegistry,
    sseEventBus: SseEventBus,
    queueService: EvalCellQueueService,
    settingsService: EvalSettingsService,
    rateLimiter: ProviderRateLimiter,
  ) {
    super(
      cells,
      runs,
      evaluator,
      costCalc,
      driverRegistry,
      sseEventBus,
      queueService,
      settingsService,
      rateLimiter,
    );
  }
}

// Legacy alias kept for the spec test that imports EvalCellWorker by name.
// Points at the Anthropic variant — unit tests mock all dependencies directly
// so the specific sub-queue name doesn't matter in test context.
export { EvalCellAnthropicWorker as EvalCellWorker };
