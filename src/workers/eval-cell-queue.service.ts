import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { attachQueueErrorLogger } from '../shared/queue-error-logger.js';

// H2: per-add job options for cell jobs. attempts/backoff drive retry; the
// removeOnComplete/removeOnFail keys bound Redis growth (BullMQ keeps completed
// and failed jobs forever otherwise). These mirror CELL_JOB_DEFAULTS in
// eval-queue.module.ts (the queue registration's defaultJobOptions); spelling
// them out here too means retention holds even if a future change enqueues
// against a queue registered without those defaults.
export const CELL_ADD_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 1000 },
  removeOnComplete: { age: 3600, count: 1000 },
  removeOnFail: { age: 86400 },
};

// H2: finalize jobs should be reaped on the same schedule as cell jobs.
// eval-svc-06-F1 fix: give finalize a small retry budget (3 attempts, capped
// exponential backoff) so a single transient DB error during finalize() or
// getById() self-heals before the 24h removeOnFail window closes the dead jobId.
// Without retries, a failed finalize job retains its deterministic jobId for 24h
// (removeOnFail.age) and BullMQ dedupes any re-enqueue against it — leaving the
// run stuck RUNNING indefinitely. With attempts:3 the transient error resolves
// in seconds, keeping the dedup window short and self-healing the run.
export const FINALIZE_ADD_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 2000 },
  removeOnComplete: { age: 3600, count: 1000 },
  removeOnFail: { age: 86400 },
};

// Main queue name. BullMQ disallows `:` in queue names (it reserves the
// colon for its own Redis key separator), so we use `-`. (The per-provider
// cell sub-queues below superseded the single `eval-cell` queue.)
export const EVAL_RUN_FINALIZE_QUEUE = 'eval-run-finalize';

/**
 * Per-provider sub-queue names (spec §10 — per-provider rate limits).
 * Each sub-queue carries its own BullMQ `limiter` config:
 *   Anthropic: 50 req/min
 *   OpenAI:    50 req/min
 *   Gemini:    60 req/min
 *   Ollama:    unlimited (no limiter)
 */
export const EVAL_CELL_QUEUE_ANTHROPIC = 'eval-cell-anthropic';
export const EVAL_CELL_QUEUE_OPENAI = 'eval-cell-openai';
export const EVAL_CELL_QUEUE_GEMINI = 'eval-cell-gemini';
export const EVAL_CELL_QUEUE_OLLAMA = 'eval-cell-ollama';

/** Maps provider enum to the sub-queue name. */
export const PROVIDER_QUEUE_NAME: Record<EvalProviderENUM, string> = {
  [EvalProviderENUM.ANTHROPIC]: EVAL_CELL_QUEUE_ANTHROPIC,
  [EvalProviderENUM.OPENAI]: EVAL_CELL_QUEUE_OPENAI,
  [EvalProviderENUM.GEMINI]: EVAL_CELL_QUEUE_GEMINI,
  [EvalProviderENUM.OLLAMA]: EVAL_CELL_QUEUE_OLLAMA,
};

/** States of a job that BullMQ will not run any more. */
const DEAD_JOB_STATES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'unknown', // there is none
]);

/** Attempt-scoped, so that a rerun is not taken for the job before it. */
const cellJobId = ({ cellId, attempt }: CellJobPayload): string =>
  `cell-${cellId}-${attempt}`;

export interface CellJobPayload {
  cellId: string;
  runId: string;
  /** Cell attempt index (0-based). Included in the BullMQ jobId so reruns
   * within the removeOnComplete retention window (1h) get a fresh jobId and
   * are not silently deduped (H1 rerun-dedup bug). */
  attempt: number;
}

export interface RunFinalizePayload {
  runId: string;
}

/**
 * Enqueues eval-cell-* (per-provider) and eval-run-finalize jobs via BullMQ.
 * When no queue is injected (e.g. in unit tests), falls back to no-op.
 *
 * M4 fix: instead of a parallel switch that silently diverges from
 * PROVIDER_QUEUE_NAME when a new enum value is added, we build a single
 * Map<EvalProviderENUM, Queue> in the constructor by iterating over
 * PROVIDER_QUEUE_NAME. getProviderQueue is then a Map.get() — same source of
 * truth. Adding a new EvalProviderENUM value only requires updating
 * PROVIDER_QUEUE_NAME; the Map and the @InjectQueue decorators pick it up.
 */
@Injectable()
export class EvalCellQueueService implements OnModuleInit {
  private readonly log = new Logger(EvalCellQueueService.name);
  private readonly providerQueues: Map<EvalProviderENUM, Queue<CellJobPayload>>;

  constructor(
    @Optional()
    @InjectQueue(EVAL_CELL_QUEUE_ANTHROPIC)
    private readonly anthropicQueue?: Queue<CellJobPayload>,
    @Optional()
    @InjectQueue(EVAL_CELL_QUEUE_OPENAI)
    private readonly openaiQueue?: Queue<CellJobPayload>,
    @Optional()
    @InjectQueue(EVAL_CELL_QUEUE_GEMINI)
    private readonly geminiQueue?: Queue<CellJobPayload>,
    @Optional()
    @InjectQueue(EVAL_CELL_QUEUE_OLLAMA)
    private readonly ollamaQueue?: Queue<CellJobPayload>,
    @Optional()
    @InjectQueue(EVAL_RUN_FINALIZE_QUEUE)
    private readonly finalizeQueue?: Queue<RunFinalizePayload>,
  ) {
    // Build a single lookup map keyed by provider enum, driven by the canonical
    // PROVIDER_QUEUE_NAME record. Any provider missing a DI-resolved queue
    // maps to undefined (consistent with @Optional() semantics in tests).
    const injected: Record<string, Queue<CellJobPayload> | undefined> = {
      [EVAL_CELL_QUEUE_ANTHROPIC]: anthropicQueue,
      [EVAL_CELL_QUEUE_OPENAI]: openaiQueue,
      [EVAL_CELL_QUEUE_GEMINI]: geminiQueue,
      [EVAL_CELL_QUEUE_OLLAMA]: ollamaQueue,
    };
    this.providerQueues = new Map<EvalProviderENUM, Queue<CellJobPayload>>();
    for (const [provider, queueName] of Object.entries(PROVIDER_QUEUE_NAME) as [
      EvalProviderENUM,
      string,
    ][]) {
      const q = injected[queueName];
      if (q) {
        this.providerQueues.set(provider, q);
      }
    }
  }

  /**
   * RES-EVAL-1: attach a sampled 'error' listener to every injected Queue.
   * Without this, a BullMQ Queue re-emitting an ioredis connection error (any
   * Redis blip, boot or mid-flight) throws synchronously — Node's
   * EventEmitter contract for an 'error' event with zero listeners — and
   * takes down the whole process (EvalQueueModule is @Global, so this isn't
   * scoped to eval functionality; every route dies). onModuleInit (not the
   * constructor) so this still runs even if a future refactor builds queues
   * lazily; today the queues are already live by construction, so either
   * hook works, but onModuleInit is the documented Nest lifecycle point for
   * "do something once this provider's dependencies are wired."
   */
  onModuleInit(): void {
    for (const [provider, queue] of this.providerQueues) {
      attachQueueErrorLogger(queue, PROVIDER_QUEUE_NAME[provider], this.log);
    }
    if (this.finalizeQueue) {
      attachQueueErrorLogger(
        this.finalizeQueue,
        EVAL_RUN_FINALIZE_QUEUE,
        this.log,
      );
    }
  }

  async enqueueCell(
    payload: CellJobPayload,
    provider: EvalProviderENUM,
  ): Promise<void> {
    this.log.log('Enqueuing eval-cell job', {
      cellId: payload.cellId,
      runId: payload.runId,
      provider,
    });
    const queue = this.getProviderQueue(provider);
    if (!queue) {
      // EVALSVC-ARCH-006: a resolved-undefined queue outside a unit test is a
      // DI wiring failure, not a normal condition to silently swallow — this
      // exact failure mode already shipped once (a duplicate provider
      // registration resolved @InjectQueue params to undefined, making this a
      // silent no-op and stalling every run at PENDING with a misleading
      // "Enqueuing…" log line as the only trace). @Optional() stays so unit
      // tests can construct this service without the full BullMQ DI graph.
      this.assertTestEnvOrThrow(
        `EvalCellQueueService.enqueueCell: no BullMQ queue resolved for provider ${provider} — DI wiring is broken`,
      );
      return;
    }
    // eval-svc-17: deterministic jobId per cell so BullMQ dedups a still-queued
    // original against a reconciler re-enqueue (the way finalize already does).
    // Worst case without this: both the reconciler and the survivor's queued job
    // fire concurrently; the second is a no-op at the markCellTerminal gate but
    // still loads the cell row and may consume a retried driver slot.
    // H1 rerun-dedup fix: suffix the jobId with the attempt counter so that
    // a rerun (attempt=1, 2, …) never collides with a still-retained completed
    // job from the previous attempt (retained up to 1h by removeOnComplete).
    // Without the suffix, BullMQ sees the same jobId in the completed set and
    // silently no-ops the add(), leaving the run stuck RUNNING.
    // The reconciler dedup intent (eval-svc-17) is preserved: if the
    // reconciler re-enqueues the same attempt, it produces the same
    // cell-${cellId}-${attempt} jobId — still a no-op, still correct.
    await queue.add('process', payload, {
      ...CELL_ADD_OPTIONS,
      jobId: cellJobId(payload),
    });
  }

  /** Whether the job of this attempt waits, runs or will be tried again. */
  async hasLiveCellJob(
    payload: CellJobPayload,
    provider: EvalProviderENUM,
  ): Promise<boolean> {
    const state = await this.getProviderQueue(provider)?.getJobState(
      cellJobId(payload),
    );
    return state !== undefined && !DEAD_JOB_STATES.has(state);
  }

  /**
   * Queue a PENDING cell again unless its job is still live; says whether it
   * did. A failed job is kept for 24 hours and BullMQ ignores an add() with its
   * id without a word, so it has to go first (eval-svc-005-02,
   * eval-svc-010-03).
   */
  async requeueCell(
    payload: CellJobPayload,
    provider: EvalProviderENUM,
  ): Promise<boolean> {
    if (await this.hasLiveCellJob(payload, provider)) return false;
    await this.getProviderQueue(provider)?.remove(cellJobId(payload));
    await this.removeFinalizeJob(payload.runId);
    await this.enqueueCell(payload, provider);
    return true;
  }

  async enqueueRunFinalize(payload: RunFinalizePayload): Promise<void> {
    this.log.log('Enqueuing eval-run-finalize job', { runId: payload.runId });
    if (!this.finalizeQueue) {
      this.assertTestEnvOrThrow(
        'EvalCellQueueService.enqueueRunFinalize: no BullMQ finalize queue resolved — DI wiring is broken',
      );
      return;
    }
    // M2: deterministic jobId so two cells finishing concurrently can't enqueue
    // two finalize jobs for the same run. BullMQ ignores an add() whose jobId
    // already exists (queued or active), so the run finalizes exactly once and
    // the first run.completed doesn't get a redundant sibling that re-tears the
    // SSE stream.
    await this.finalizeQueue.add('finalize', payload, {
      ...FINALIZE_ADD_OPTIONS,
      jobId: `finalize-${payload.runId}`,
    });
  }

  /**
   * EVALSVC-ARCH-006: throws unless NODE_ENV is the unit-test environment,
   * where a queue is legitimately absent (the service is constructed directly
   * with some/all @Optional() params undefined, with no BullMQ DI graph at
   * all). e2e always registers the real BullMQ queues (EvalQueueModule is not
   * gated by EVAL_DISABLE_WORKERS — only the worker PROCESSORS are), so this
   * only ever fires for a genuine production/dev DI misconfiguration.
   */
  private assertTestEnvOrThrow(message: string): void {
    if (process.env.NODE_ENV === 'test') return;
    throw new Error(message);
  }

  /**
   * Removes the retained completed finalize job for a run from Redis.
   *
   * H1 finalize-leg fix: `finalize-${runId}` is deterministic and retained for
   * 1h by `removeOnComplete`. When a user reruns a cell within that window,
   * the run is RUNNING again — but the retained completed finalize
   * job still blocks the rerun's `enqueueRunFinalize` (BullMQ dedupes against
   * it and silently no-ops the add). Calling this before the rerun proceeds
   * clears the retained entry so the rerun can enqueue a fresh finalize job.
   *
   * `queue.remove` is a no-op when the job does not exist (first run, or
   * retention already expired) — safe to call unconditionally.
   */
  async removeFinalizeJob(runId: string): Promise<void> {
    await this.finalizeQueue?.remove(`finalize-${runId}`);
  }

  private getProviderQueue(
    provider: EvalProviderENUM,
  ): Queue<CellJobPayload> | undefined {
    return this.providerQueues.get(provider);
  }
}
