import type { Queue } from 'bullmq';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import {
  EvalCellQueueService,
  CELL_ADD_OPTIONS,
  FINALIZE_ADD_OPTIONS,
} from './eval-cell-queue.service.js';

// `on` is typed to the EventEmitter registration shape so tests can pull the
// registered handler out of `on.mock.calls` without landing on `any`.
type QueueOnMock = jest.Mock<unknown, [string, (err: Error) => void]>;

function fakeQueue(): {
  add: jest.Mock;
  remove: jest.Mock;
  getJobState: jest.Mock;
  on: QueueOnMock;
} {
  return {
    getJobState: jest.fn().mockResolvedValue('unknown'),
    add: jest.fn().mockResolvedValue(undefined),
    remove: jest.fn().mockResolvedValue(undefined),
    on: jest.fn<unknown, [string, (err: Error) => void]>(),
  };
}

describe('EvalCellQueueService (H2 retention)', () => {
  it('enqueues cell jobs with removeOnComplete/removeOnFail retention', async () => {
    const anthropic = fakeQueue();
    const svc = new EvalCellQueueService(
      anthropic as unknown as Queue,
      undefined,
      undefined,
      undefined,
      undefined,
    );

    await svc.enqueueCell(
      { cellId: 'c1', runId: 'r1', attempt: 0 },
      EvalProviderENUM.ANTHROPIC,
    );

    // eval-svc-17 + H1 fix: jobId is attempt-scoped so reruns never collide
    // with a retained completed job from the prior attempt.
    expect(anthropic.add).toHaveBeenCalledWith(
      'process',
      { cellId: 'c1', runId: 'r1', attempt: 0 },
      { ...CELL_ADD_OPTIONS, jobId: 'cell-c1-0' },
    );
    expect(CELL_ADD_OPTIONS.removeOnComplete).toEqual({
      age: 3600,
      count: 1000,
    });
    expect(CELL_ADD_OPTIONS.removeOnFail).toEqual({ age: 86400 });
  });

  it('enqueues finalize jobs with retention', async () => {
    const finalize = fakeQueue();
    const svc = new EvalCellQueueService(
      undefined,
      undefined,
      undefined,
      undefined,
      finalize as unknown as Queue,
    );

    await svc.enqueueRunFinalize({ runId: 'r1' });

    expect(finalize.add).toHaveBeenCalledWith(
      'finalize',
      { runId: 'r1' },
      {
        ...FINALIZE_ADD_OPTIONS,
        jobId: 'finalize-r1',
      },
    );
    expect(FINALIZE_ADD_OPTIONS.removeOnComplete).toEqual({
      age: 3600,
      count: 1000,
    });
    expect(FINALIZE_ADD_OPTIONS.removeOnFail).toEqual({ age: 86400 });
    // eval-svc-06-F1: finalize jobs must have a retry budget so a transient DB
    // error self-heals within seconds rather than leaving the run stuck RUNNING
    // for up to 24h (the removeOnFail retention window).
    expect(FINALIZE_ADD_OPTIONS.attempts).toBeGreaterThanOrEqual(3);
    expect(FINALIZE_ADD_OPTIONS.backoff).toBeDefined();
  });

  // H1 rerun dedup bug: when a cell is re-run within the removeOnComplete
  // retention window (1h), BullMQ sees the old completed job still present under
  // the deterministic jobId and silently no-ops the second add(). The run is left
  // stuck RUNNING because resetForRerun() already marked it RUNNING.
  //
  // Fix: include the cell's `attempt` counter in the jobId so each rerun gets a
  // unique jobId — attempt=0 produces `cell-${cellId}-0`, attempt=1 produces
  // `cell-${cellId}-1`, etc.
  it('uses attempt-scoped jobId so reruns (attempt > 0) are never deduped by BullMQ (H1)', async () => {
    const anthropic = fakeQueue();
    const svc = new EvalCellQueueService(
      anthropic as unknown as Queue,
      undefined,
      undefined,
      undefined,
      undefined,
    );

    // First run: attempt 0
    await svc.enqueueCell(
      { cellId: 'c-rerun', runId: 'r-rerun', attempt: 0 },
      EvalProviderENUM.ANTHROPIC,
    );
    // Rerun: attempt 1 (cell was reset to PENDING with attempt=1 by rerun())
    await svc.enqueueCell(
      { cellId: 'c-rerun', runId: 'r-rerun', attempt: 1 },
      EvalProviderENUM.ANTHROPIC,
    );

    expect(anthropic.add).toHaveBeenCalledTimes(2);
    const jobIds = (
      anthropic.add.mock.calls as [unknown, unknown, { jobId: string }][]
    ).map((c) => c[2].jobId);
    // The two jobIds MUST be different so BullMQ does not dedup the rerun.
    expect(jobIds[0]).toBe('cell-c-rerun-0');
    expect(jobIds[1]).toBe('cell-c-rerun-1');
    expect(jobIds[0]).not.toBe(jobIds[1]);
  });

  // H1 finalize-leg fix: resetForRerun calls removeFinalizeJob before the
  // rerun proceeds so the retained completed finalize job cannot dedup the
  // rerun's fresh enqueueRunFinalize call.
  it('removeFinalizeJob calls queue.remove with the deterministic finalize jobId (H1 finalize leg)', async () => {
    const finalize = fakeQueue();
    const svc = new EvalCellQueueService(
      undefined,
      undefined,
      undefined,
      undefined,
      finalize as unknown as Queue,
    );

    await svc.removeFinalizeJob('run-xyz');

    expect(finalize.remove).toHaveBeenCalledWith('finalize-run-xyz');
  });

  it('removeFinalizeJob is a no-op when no finalize queue is injected', async () => {
    const svc = new EvalCellQueueService(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    // Must not throw — safe no-op when queue is absent (test environment).
    await expect(svc.removeFinalizeJob('run-no-queue')).resolves.not.toThrow();
  });

  describe('EVALSVC-ARCH-006 — missing queue throws outside the unit-test environment', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    afterEach(() => {
      process.env.NODE_ENV = prevNodeEnv;
    });

    it('enqueueCell throws when the provider queue is unresolved and NODE_ENV is not test', async () => {
      process.env.NODE_ENV = 'production';
      // No queue injected for ANTHROPIC at all (all @Optional() params undefined).
      const svc = new EvalCellQueueService(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      );

      // Pre-fix, this resolved successfully (silent no-op) in every
      // environment — the exact "Enqueuing…" log line with no real enqueue
      // that the eval-queue.module.ts comment describes as having already
      // caused a production stuck-at-PENDING outage.
      await expect(
        svc.enqueueCell(
          { cellId: 'c1', runId: 'r1', attempt: 0 },
          EvalProviderENUM.ANTHROPIC,
        ),
      ).rejects.toThrow(/DI wiring is broken/);
    });

    it('enqueueRunFinalize throws when the finalize queue is unresolved and NODE_ENV is not test', async () => {
      process.env.NODE_ENV = 'development';
      const svc = new EvalCellQueueService(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      );

      await expect(svc.enqueueRunFinalize({ runId: 'r1' })).rejects.toThrow(
        /DI wiring is broken/,
      );
    });

    it('enqueueCell stays a silent no-op when NODE_ENV=test (unit-test convenience)', async () => {
      process.env.NODE_ENV = 'test';
      const svc = new EvalCellQueueService(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      );

      await expect(
        svc.enqueueCell(
          { cellId: 'c1', runId: 'r1', attempt: 0 },
          EvalProviderENUM.ANTHROPIC,
        ),
      ).resolves.toBeUndefined();
    });
  });

  it('dedups finalize via a deterministic jobId (M2)', async () => {
    const finalize = fakeQueue();
    const svc = new EvalCellQueueService(
      undefined,
      undefined,
      undefined,
      undefined,
      finalize as unknown as Queue,
    );

    // Two concurrent cells enqueue finalize for the same run.
    await svc.enqueueRunFinalize({ runId: 'run-dedup' });
    await svc.enqueueRunFinalize({ runId: 'run-dedup' });

    // Both calls carry the SAME jobId; BullMQ ignores the second add() for an
    // existing jobId, so the run finalizes once.
    expect(finalize.add).toHaveBeenCalledTimes(2);
    const jobIds = finalize.add.mock.calls.map(
      (c: [unknown, unknown, { jobId: string }]) => c[2].jobId,
    );
    expect(jobIds).toEqual(['finalize-run-dedup', 'finalize-run-dedup']);
  });

  // RES-EVAL-1: every injected Queue must get an 'error' listener via
  // onModuleInit, or a BullMQ Queue re-emitting an ioredis connection error
  // (any Redis blip) throws synchronously and kills the whole process —
  // EvalQueueModule is @Global, so that takes down every unrelated route too.
  describe('onModuleInit (RES-EVAL-1)', () => {
    it('attaches an error listener to every injected queue (4 cell queues + finalize)', () => {
      const anthropic = fakeQueue();
      const openai = fakeQueue();
      const gemini = fakeQueue();
      const ollama = fakeQueue();
      const finalize = fakeQueue();
      const svc = new EvalCellQueueService(
        anthropic as unknown as Queue,
        openai as unknown as Queue,
        gemini as unknown as Queue,
        ollama as unknown as Queue,
        finalize as unknown as Queue,
      );

      svc.onModuleInit();

      for (const q of [anthropic, openai, gemini, ollama, finalize]) {
        expect(q.on).toHaveBeenCalledTimes(1);
        expect(q.on).toHaveBeenCalledWith('error', expect.any(Function));
      }
    });

    it('the attached listener does not throw when the queue emits error, and logs (proves the crash is fixed)', () => {
      const anthropic = fakeQueue();
      const svc = new EvalCellQueueService(
        anthropic as unknown as Queue,
        undefined,
        undefined,
        undefined,
        undefined,
      );

      svc.onModuleInit();

      const errorHandler = anthropic.on.mock.calls.find(
        (c: [string, unknown]) => c[0] === 'error',
      )?.[1] as (err: Error) => void;
      expect(errorHandler).toBeDefined();
      expect(() => errorHandler(new Error('ECONNREFUSED'))).not.toThrow();
    });

    it('skips undefined queues without throwing (matches @Optional() semantics)', () => {
      const svc = new EvalCellQueueService(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      );

      expect(() => svc.onModuleInit()).not.toThrow();
    });
  });
});

// BullMQ ignores an add() for a job id it still knows, whatever its state.
describe('EvalCellQueueService.requeueCell (eval-svc-005-02, eval-svc-010-03)', () => {
  const PAYLOAD = { cellId: 'c1', runId: 'r1', attempt: 2 };

  function requeue(state: string) {
    const openai = fakeQueue();
    const finalize = fakeQueue();
    openai.getJobState.mockResolvedValue(state);
    const svc = new EvalCellQueueService(
      undefined,
      openai as unknown as Queue,
      undefined,
      undefined,
      finalize as unknown as Queue,
    );
    const done = svc.requeueCell(PAYLOAD, EvalProviderENUM.OPENAI);
    return { done, openai, finalize };
  }

  it.each(['failed', 'completed', 'unknown'])(
    'takes a %s job away and adds a new one',
    async (state) => {
      const { done, openai, finalize } = requeue(state);
      expect(await done).toBe(true);
      expect(openai.getJobState).toHaveBeenCalledWith('cell-c1-2');
      expect(openai.remove).toHaveBeenCalledWith('cell-c1-2');
      expect(openai.add).toHaveBeenCalledWith(
        'process',
        PAYLOAD,
        expect.objectContaining({ jobId: 'cell-c1-2' }),
      );
      expect(openai.remove.mock.invocationCallOrder[0]).toBeLessThan(
        openai.add.mock.invocationCallOrder[0],
      );
      // A finalize job that ran too early would hold up the next one.
      expect(finalize.remove).toHaveBeenCalledWith('finalize-r1');
    },
  );

  it.each(['waiting', 'active', 'delayed', 'prioritized'])(
    'leaves a %s job alone',
    async (state) => {
      const { done, openai } = requeue(state);
      expect(await done).toBe(false);
      expect(openai.remove).not.toHaveBeenCalled();
      expect(openai.add).not.toHaveBeenCalled();
    },
  );
});
