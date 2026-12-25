import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
} from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity.js';
import { z } from 'zod';
import {
  EvalOutputEnforcementENUM,
  EvalOutputFormatENUM,
  EvalProviderENUM,
  EvalRunCellStatusENUM,
  EvalRunStatusENUM,
  EvalTypeENUM,
} from '@redbricksoftware/eval-svc-sdk/types';
import { applyOutputContractToPrompt } from '../llmMcpClient/output-contract.js';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity.js';
import {
  TERMINAL_CELL_STATUSES,
  NON_TERMINAL_CELL_STATUSES,
  isTerminalCellStatus,
} from '../run-cells/cell-status.util.js';
import { returningRows } from '../common/returning-rows.js';
import { RunEntity } from '../runs/entities/run.entity.js';
import { EvalAttachmentEntity } from '../attachments/entities/eval-attachment.entity.js';
import { EvaluatorService } from '../evaluator/evaluator.service.js';
import { isTextEval } from '../evaluator/eval-type.util.js';
import {
  EVALUATOR_ERROR_CODE,
  truncationErrorCodeForFinishReason,
} from '../evaluator/evaluator-error-codes.js';
import type {
  CostCalcInput,
  CostCalculator,
} from '../costCalculator/cost-calculator.interface.js';
import type { JudgeVerdict } from '../judge/judge.service.js';
import { COST_CALCULATOR_TOKEN } from '../costCalculator/cost-calculator.module.js';
import { DriverRegistry } from '../llmMcpClient/drivers/index.js';
import {
  DriverError,
  isRetriable,
  type DriverErrorCode,
} from '../llmMcpClient/errors.js';
import { SseEventBus } from '../sse/sse-event-bus.js';
import { SSE_EVENT } from '../sse/sse-event-names.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import { apiKeyForProvider } from '../dto/eval-settings.dto.js';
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
import { closeWorker } from '../shared/close-worker.js';
import { createSampledErrorLogger } from '../shared/queue-error-logger.js';

// EVALCELLWORK-1-2: single-source the PROVIDER_AUTH_FAIL error code so the
// catch-path comparison AND the short-circuit UPDATE's SQL both reference one
// value. Typed as DriverErrorCode, so a rename of that union member surfaces
// here as a compile error instead of silently drifting from the SQL literal.
const PROVIDER_AUTH_FAIL_CODE: DriverErrorCode = 'PROVIDER_AUTH_FAIL';

// M7: Zod schema for the run's testCaseSnapshot jsonb. Validated at the worker
// boundary (was an unchecked `as TestCaseSnapshot`) so shape drift surfaces as
// a loud error code instead of the worker sending garbage to the model.
const TestCaseSnapshotSchema = z.object({
  evalType: z.nativeEnum(EvalTypeENUM),
  outputFormat: z
    .nativeEnum(EvalOutputFormatENUM)
    .nullable()
    .optional()
    .default(null),
  outputSchema: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .default(null),
  outputSample: z.string().nullable().optional().default(null),
  outputEnforcement: z
    .nativeEnum(EvalOutputEnforcementENUM)
    .optional()
    .default(EvalOutputEnforcementENUM.NONE),
  expectedJson: z.unknown(),
  // H15: gold text reference for TEXT_CLOSE. Older snapshots predate the column,
  // so accept missing/null and default to null.
  expectedText: z.string().nullable().optional().default(null),
  evalPrompt: z.string().nullable(),
  systemPrompt: z.string(),
  userPrompt: z.string(),
  inputData: z.string(),
  // The judge that was priced with the run. A run from before it was kept is
  // graded by the one of the settings.
  judge: z
    .object({
      provider: z.nativeEnum(EvalProviderENUM),
      modelId: z.string(),
    })
    .optional(),
  // Lightweight attachment references; older snapshots predate this field so
  // default to []. Bytes are resolved right before driver.invoke().
  attachments: z
    .array(
      z.object({
        id: z.string().uuid(),
        sha256: z.string().min(1),
        mimeType: z.string().min(1),
        filename: z.string().optional(),
      }),
    )
    .optional()
    .default([]),
});
type TestCaseSnapshot = z.infer<typeof TestCaseSnapshotSchema>;

/**
 * Core worker logic shared by all four provider-specific workers.
 * Split into per-provider classes so each sub-queue gets its own BullMQ
 * limiter config (spec §10: Anthropic/OpenAI 50/min, Gemini 60/min, Ollama
 * unlimited). All four classes extend this base and forward to process().
 *
 * The injection metadata lives HERE, not on the subclasses. Each subclass
 * declares no constructor of its own, so TypeScript emits no `design:paramtypes`
 * for it and `Reflect.getMetadata` resolves both that and the
 * `@Inject`/`@InjectRepository` self-declared deps up the prototype chain to
 * this class. Keep this class decorated — the metadata is only emitted for a
 * decorated declaration — and keep the subclasses constructor-less, or they
 * shadow the inherited metadata with their own. One copy of a 9-dependency
 * constructor replaces four identical pass-throughs that had to be edited in
 * lockstep; eval-cell.worker.di.spec.ts pins the resolution.
 */
@Injectable()
export class EvalCellWorkerBase extends WorkerHost implements OnModuleDestroy {
  protected readonly log = new Logger(EvalCellWorkerBase.name);

  // RES-EVAL-1: sampled 'error' listener for this instance's underlying
  // BullMQ Worker. Without it, the Worker re-emitting an ioredis connection
  // error (any Redis blip) throws synchronously — 'error' with zero
  // listeners is Node's EventEmitter contract — and kills the whole process.
  // Wired via @OnWorkerEvent below (not an onModuleInit hook poking
  // `this.worker`): `this.worker` only becomes valid once StartupReconciler has
  // the workers registered, whereas @OnWorkerEvent is registered by
  // BullExplorer in the same pass that constructs the worker. `this.constructor.name`
  // resolves to the actual per-provider subclass (EvalCellAnthropicWorker,
  // EvalCellOpenAIWorker, ...) so sampled counts/logs stay per-queue.
  private readonly logWorkerError = createSampledErrorLogger(
    this.constructor.name,
    this.log,
  );

  @OnWorkerEvent('error')
  onWorkerError(err: Error): void {
    this.logWorkerError(err);
  }

  constructor(
    @InjectRepository(RunCellEntity)
    protected readonly cells: Repository<RunCellEntity>,
    @InjectRepository(RunEntity)
    protected readonly runs: Repository<RunEntity>,
    protected readonly evaluator: EvaluatorService,
    @Inject(COST_CALCULATOR_TOKEN)
    protected readonly costCalc: CostCalculator,
    protected readonly driverRegistry: DriverRegistry,
    protected readonly sseEventBus: SseEventBus,
    protected readonly queueService: EvalCellQueueService,
    protected readonly settingsService: EvalSettingsService,
    protected readonly rateLimiter: ProviderRateLimiter,
    @Optional()
    @InjectRepository(EvalAttachmentEntity)
    protected readonly attachmentsRepo?: Repository<EvalAttachmentEntity>,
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
    await closeWorker(this);
  }

  async process(job: Job<CellJobPayload>): Promise<void> {
    const { cellId, runId, attempt } = job.data;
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
    if (isTerminalCellStatus(cell.status)) {
      this.log.log('Cell already in terminal status, skipping', {
        cellId,
        status: cell.status,
      });
      // Re-check the finalize gate before bailing. A transient failure can land
      // AFTER markCellTerminal flipped this cell terminal but BEFORE the run was
      // finalized (the counter UPDATE, the SSE publish, or enqueueRunFinalize
      // itself); the BullMQ retry then arrives here, and a bare return would
      // leave a fully-terminal run stranded RUNNING until the next service
      // restart — StartupReconciler only runs OnApplicationBootstrap.
      // enqueueRunFinalize is idempotent (deterministic `finalize-${runId}`
      // jobId), so re-checking costs one COUNT and can only heal.
      if (await this.isRunTerminal(runId)) {
        await this.queueService.enqueueRunFinalize({ runId });
      }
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
      await this.failCellErrored(
        job.data,
        runId,
        'INVALID_SNAPSHOT',
        'run.testCaseSnapshot failed schema validation',
      );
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
    // The attempt too: a sweep that read the cell before a rerun can queue the
    // attempt before it, which nobody wants to pay for (eval-svc-007-02).
    const runningUpdate = await this.cells.update(
      { id: cellId, attempt, status: In([...NON_TERMINAL_CELL_STATUSES]) },
      { status: EvalRunCellStatusENUM.RUNNING },
    );
    if ((runningUpdate.affected ?? 0) === 0) {
      this.log.log(
        'Cell was concurrently short-circuited or rerun before it could start, skipping',
        { cellId, runId, attempt },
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
      // EVALCELLWORK-1-2: the IN-list statuses are bound as parameters off the
      // TS enum (matching the sibling `status = $2` cast) rather than inlined as
      // 'PENDING'/'RUNNING' SQL literals, so an enum-member rename propagates
      // here at compile time instead of silently breaking the WHERE match.
      `UPDATE runs
         SET status = $2::eval_run_status_enum,
             "startedAt" = COALESCE("startedAt", $3)
       WHERE id = $1
         AND status IN (
           $4::eval_run_status_enum,
           $5::eval_run_status_enum
         )`,
      [
        runId,
        EvalRunStatusENUM.RUNNING,
        new Date(),
        EvalRunStatusENUM.PENDING,
        EvalRunStatusENUM.RUNNING,
      ],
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

      // Resolve any attached image bytes right before driver.invoke(). If a
      // referenced attachment is missing, fail cleanly as ATTACHMENT_NOT_FOUND
      // without acquiring a rate-limiter slot or invoking the provider.
      const images: Array<{ mimeType: string; dataBase64: string }> = [];
      if (snapshot.attachments.length > 0) {
        const uniqueIds = [...new Set(snapshot.attachments.map((a) => a.id))];
        const rows = this.attachmentsRepo
          ? await this.attachmentsRepo.find({ where: { id: In(uniqueIds) } })
          : [];
        const byId = new Map<string, EvalAttachmentEntity>(
          rows.map((row) => [row.id, row]),
        );
        for (const ref of snapshot.attachments) {
          const found = byId.get(ref.id);
          if (!found) {
            this.log.error('Attachment not found for cell, erroring cell', {
              cellId,
              runId,
              attachmentId: ref.id,
            });
            await this.failCellErrored(
              job.data,
              runId,
              'ATTACHMENT_NOT_FOUND',
              `Attachment ${ref.id} not found`,
            );
            return;
          }
          images.push({
            mimeType: found.mimeType,
            dataBase64: found.data.toString('base64'),
          });
        }
      }

      // EVALSVC-PERF-001: acquire a slot from the SAME shared budget
      // JudgeService.judge() consumes from, so real provider request volume
      // (model call + any judge call this cell also triggers) never exceeds
      // the configured per-provider cap. Additive to (not a replacement for)
      // the BullMQ queue's own job-start limiter above.
      await this.rateLimiter.acquire(cell.provider);

      const effectiveFormat =
        snapshot.outputFormat ??
        (isTextEval(snapshot.evalType)
          ? EvalOutputFormatENUM.TEXT
          : EvalOutputFormatENUM.JSON);
      const userPrompt = applyOutputContractToPrompt({
        userPrompt: `${snapshot.userPrompt}\n\nInput Data:\n${snapshot.inputData}`,
        outputFormat: effectiveFormat,
        outputSchema: snapshot.outputSchema,
        outputSample: snapshot.outputSample,
        outputEnforcement: snapshot.outputEnforcement,
      });

      const startMs = Date.now();
      const result = await driver.invoke({
        systemPrompt: snapshot.systemPrompt,
        userPrompt,
        ...(images.length > 0 ? { images } : {}),
        tools: [],
        ...(effectiveFormat === EvalOutputFormatENUM.JSON
          ? { responseFormat: 'json' as const }
          : {}),
        ...(snapshot.outputEnforcement === EvalOutputEnforcementENUM.NATIVE &&
        effectiveFormat === EvalOutputFormatENUM.JSON &&
        snapshot.outputSchema
          ? { outputSchema: snapshot.outputSchema }
          : {}),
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
          capturedJson = parseJsonWithFenceFallback(capturedOutput ?? '');
        } catch {
          parseError = 'MODEL_OUTPUT_INVALID_JSON';
        }
      }

      // 4. Evaluate
      let status: EvalRunCellStatusENUM;
      let judgeVerdict: JudgeVerdict | null = null;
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
          judge: snapshot.judge,
        });
        status = evalResult.status;
        judgeVerdict = evalResult.judgeVerdict;
        diffSummary = evalResult.diffSummary;
        errorCode = evalResult.errorCode;
      }

      // Phase B: a response truncated at the output-token cap (finishReason
      // 'length') or refused (finishReason 'refusal') is an infra/cap artifact,
      // not a genuine model mapping miss — reclassify a would-be FAILED to
      // ERRORED (its own erroredCells bucket, NOT held against pass/fail). A
      // PASSED result stays PASSED, and a complete-but-wrong answer
      // (finishReason 'stop', bad/absent JSON) stays FAILED.
      let errorMessage: string | null = null;
      if (status === EvalRunCellStatusENUM.FAILED) {
        const truncationCode = truncationErrorCodeForFinishReason(
          result.finishReason,
        );
        if (truncationCode) {
          status = EvalRunCellStatusENUM.ERRORED;
          errorCode = truncationCode;
          errorMessage =
            truncationCode === EVALUATOR_ERROR_CODE.MODEL_OUTPUT_TRUNCATED
              ? 'model output was truncated at the output-token cap (finishReason: length)'
              : 'model refused to answer (finishReason: refusal)';
        }
      }

      // 5. Compute cost: the model's call and the judge's (eval-svc-003-07).
      const calls: CostCalcInput[] = [
        {
          provider: cell.provider,
          modelId: cell.modelId,
          tokens: { in: result.tokens.in, out: result.tokens.out },
        },
      ];
      if (judgeVerdict?.usage) calls.push(judgeVerdict.usage);

      let costUsd: number | null = null;
      for (const call of calls) {
        const usd = await this.costCalc.calculateCost(call).catch(() => null);
        if (usd !== null) {
          costUsd = (costUsd ?? 0) + usd;
        } else if (call.provider !== EvalProviderENUM.OLLAMA) {
          // EVALSVC-BUG-018: an unknown price is said per cell, or the run's
          // totalCostUsd would be too low without a word. A known part is kept.
          // Ollama is local/free, so exclude it defensively.
          errorCode = errorCode ?? 'COST_CALC_UNAVAILABLE';
        }
      }

      // 6. Persist cell.
      // M2: gate on the actual non-terminal→terminal transition. The cell
      // update only fires WHERE status IN (PENDING, RUNNING); `affected` tells us
      // whether THIS process() call is the one that transitioned the cell. The
      // run-counter increment + SSE then run only when affected, so a BullMQ
      // retry or a post-increment failure on a re-run can't double-count.
      const transitioned = await this.markCellTerminal(job.data, {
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
        // Phase B: carries the truncation/refusal diagnostic when the finish-
        // reason gate above reclassified the cell to ERRORED; null otherwise.
        errorMessage,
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
      // A non-Error throw (a rejected string from a provider SDK, say) has no
      // `.message`; TypeORM drops undefined properties from update(), so the
      // cell would land ERRORED with a NULL errorMessage — the one field an
      // operator has to diagnose it.
      const errorMessage = e instanceof Error ? e.message : String(e);
      const retriable = isRetriable(e);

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

      if (retriable && attemptsRemain) {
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
      const transitioned = await this.markCellTerminal(job.data, {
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
      if (errorCode === PROVIDER_AUTH_FAIL_CODE) {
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
      if (retriable) {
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
    // EVALCELLWORK-1-2: the SET-clause enum values (ERRORED cell status,
    // PROVIDER_AUTH_FAIL error code) are bound as parameters off their TS
    // constants — matching the sibling `provider = $3::eval_provider_enum`
    // cast — instead of inlined as SQL string literals, so an enum-member (or
    // DriverErrorCode) rename propagates here at compile time. The variadic
    // NON_TERMINAL_CELL_STATUSES filter stays at the TAIL of the params array
    // (scalars $1-$7 first, status list $8+) so `params.slice(-N)` still isolates
    // it: this SQL and the TypeORM gates above stay one definition (a SKIPPED
    // sibling must not be resurrected into ERRORED, and a future non-terminal
    // status must be).
    const erroredStatusParam = `$6::eval_run_cell_status_enum`;
    const errorCodeParam = `$7`;
    const statusPlaceholders = NON_TERMINAL_CELL_STATUSES.map(
      (_, i) => `$${8 + i}::eval_run_cell_status_enum`,
    ).join(', ');
    const rows = returningRows<{ id: string }>(
      await this.cells.query(
        `UPDATE run_cells SET
           status = ${erroredStatusParam},
           "errorCode" = ${errorCodeParam},
           "errorMessage" = 'Provider auth failed; sibling cell short-circuited the slice.',
           "completedAt" = $1
         WHERE "runId" = $2
           AND provider = $3::eval_provider_enum
           AND "modelId" = $4
           AND status IN (${statusPlaceholders})
           AND id != $5
         RETURNING id`,
        [
          now,
          runId,
          provider,
          modelId,
          excludeCellId,
          EvalRunCellStatusENUM.ERRORED,
          PROVIDER_AUTH_FAIL_CODE,
          ...NON_TERMINAL_CELL_STATUSES,
        ],
      ),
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
   * (TERMINAL_CELL_STATUSES). Source of truth is `run_cells`, not the cached
   * counters on `runs` — `resetForRerun()` zeros those counters but doesn't
   * touch sibling cells, so a counter-based gate would never refire after a
   * per-cell rerun on a multi-cell run.
   */
  private async isRunTerminal(runId: string): Promise<boolean> {
    const run = await this.runs.findOne({ where: { id: runId } });
    if (!run) return false;
    const terminalCount = await this.cells.count({
      where: { runId, status: In([...TERMINAL_CELL_STATUSES]) },
    });
    return terminalCount >= run.totalCells;
  }

  /**
   * M2: write the cell's terminal status + result fields ONLY if the cell is
   * still non-terminal, and in the attempt of the job (i.e. this process() call is
   * the one performing the non-terminal→terminal transition). Returns true iff a row was actually
   * updated. Callers gate the run-counter increment and the cell.completed SSE
   * on the return value, so neither a BullMQ retry nor a post-increment failure
   * (success path increments, then throws, catch path re-marks) can double-count.
   */
  private async failCellErrored(
    jobData: CellJobPayload,
    runId: string,
    errorCode: string,
    errorMessage: string,
  ): Promise<void> {
    const transitioned = await this.markCellTerminal(jobData, {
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
          cellId: jobData.cellId,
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
  }

  private async markCellTerminal(
    { cellId, attempt }: CellJobPayload,
    fields: QueryDeepPartialEntity<RunCellEntity>,
  ): Promise<boolean> {
    const res = await this.cells.update(
      { id: cellId, attempt, status: In([...NON_TERMINAL_CELL_STATUSES]) },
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
 *
 * A subclass is nothing but a queue binding, so none of them declares a
 * constructor: Nest resolves their dependencies from EvalCellWorkerBase's
 * (see the note there), and BullExplorer reads the @Processor/worker-options
 * metadata off the subclass itself. eval-cell.worker.di.spec.ts pins both
 * halves of that contract.
 */
@Processor(EVAL_CELL_QUEUE_ANTHROPIC, {
  concurrency: CELL_CONCURRENCY,
  limiter: { max: 50, duration: 60_000 },
})
@Injectable()
export class EvalCellAnthropicWorker extends EvalCellWorkerBase {}

@Processor(EVAL_CELL_QUEUE_OPENAI, {
  concurrency: CELL_CONCURRENCY,
  limiter: { max: 50, duration: 60_000 },
})
@Injectable()
export class EvalCellOpenAIWorker extends EvalCellWorkerBase {}

@Processor(EVAL_CELL_QUEUE_GEMINI, {
  concurrency: CELL_CONCURRENCY,
  limiter: { max: 60, duration: 60_000 },
})
@Injectable()
export class EvalCellGeminiWorker extends EvalCellWorkerBase {}

@Processor(EVAL_CELL_QUEUE_OLLAMA, {
  concurrency: CELL_CONCURRENCY,
  // No limiter — Ollama is a local service (spec §10: "Ollama unlimited").
})
@Injectable()
export class EvalCellOllamaWorker extends EvalCellWorkerBase {}

/**
 * Parse JSON model output, stripping a single outer markdown code fence
 * (e.g. ```json ... ``` or ``` ... ```) if bare JSON.parse fails.
 * Rethrows on genuinely invalid JSON so callers still record MODEL_OUTPUT_INVALID_JSON.
 */
function parseJsonWithFenceFallback(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (firstErr) {
    const trimmed = raw.trim();
    const match = /^```(?:json\b)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
    if (match) {
      return JSON.parse(match[1]);
    }
    throw firstErr;
  }
}

// Legacy alias kept for the spec test that imports EvalCellWorker by name.
// Points at the Anthropic variant — unit tests mock all dependencies directly
// so the specific sub-queue name doesn't matter in test context.
export { EvalCellAnthropicWorker as EvalCellWorker };
