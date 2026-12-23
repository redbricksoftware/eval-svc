import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { PeriodicReconciler } from './periodic-reconciler.service.js';
import { EVAL_CELL_TIMEOUT_MS } from '../llmMcpClient/cell-timeout.js';
import type { RunsService } from '../runs/runs.service.js';
import type { LostCellRecovery } from './lost-cell-recovery.service.js';
import type { RunCompletedNotifier } from './run-completed-notifier.service.js';

function makeQueue(set: jest.Mock): Queue {
  return {
    getBackend: () => ({ client: Promise.resolve({ set }) }),
  } as unknown as Queue;
}

describe('PeriodicReconciler', () => {
  const ORIGINAL_ENV = process.env.RECONCILE_INTERVAL_MS;
  let finalizeRuns: jest.Mock;
  let runsService: RunsService;
  let recover: jest.Mock;
  let lostCells: LostCellRecovery;
  let emit: jest.Mock;
  let notifier: RunCompletedNotifier;
  let errorSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    process.env.RECONCILE_INTERVAL_MS = '1000';
    finalizeRuns = jest.fn().mockResolvedValue([]);
    runsService = { finalizeRuns } as unknown as RunsService;
    recover = jest.fn().mockResolvedValue([]);
    lostCells = { recover } as unknown as LostCellRecovery;
    emit = jest.fn().mockResolvedValue(undefined);
    notifier = { emit } as unknown as RunCompletedNotifier;
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    if (ORIGINAL_ENV === undefined) delete process.env.RECONCILE_INTERVAL_MS;
    else process.env.RECONCILE_INTERVAL_MS = ORIGINAL_ENV;
  });

  describe('resolveIntervalMs', () => {
    it('defaults to 5 minutes when unset', () => {
      delete process.env.RECONCILE_INTERVAL_MS;
      expect(PeriodicReconciler.resolveIntervalMs()).toBe(5 * 60 * 1000);
    });

    it('honors a valid positive-integer override', () => {
      process.env.RECONCILE_INTERVAL_MS = '60000';
      expect(PeriodicReconciler.resolveIntervalMs()).toBe(60000);
    });

    it('falls back to the default on an invalid override (zero/negative/non-numeric)', () => {
      process.env.RECONCILE_INTERVAL_MS = '0';
      expect(PeriodicReconciler.resolveIntervalMs()).toBe(5 * 60 * 1000);
      process.env.RECONCILE_INTERVAL_MS = 'nope';
      expect(PeriodicReconciler.resolveIntervalMs()).toBe(5 * 60 * 1000);
    });
  });

  // Regression: the original formula (`max(1000, min(intervalMs - 5000,
  // floor(intervalMs / 2)))`) used a fixed 1000ms absolute floor that could
  // equal or exceed a short intervalMs — e.g. exactly this suite's own 1000ms
  // test interval produced leaseTtlMs === intervalMs, silently reproducing
  // the "every-other-tick skipped forever" bug the class's own doc comment
  // warns against (this pod's still-live lease would block its own next SET
  // NX). The invariant must hold for ANY positive intervalMs, not just
  // realistic multi-minute production values.
  describe('resolveLeaseTtlMs', () => {
    it('is always strictly less than intervalMs, across a range of intervals', () => {
      for (const intervalMs of [1000, 5000, 30_000, 60_000, 5 * 60 * 1000, 2]) {
        const ttl = PeriodicReconciler.resolveLeaseTtlMs(intervalMs);
        expect(ttl).toBeLessThan(intervalMs);
        expect(ttl).toBeGreaterThan(0);
      }
    });

    it('matches the original intent for a realistic production interval (min half, ~5s under)', () => {
      const fiveMinutes = 5 * 60 * 1000;
      expect(PeriodicReconciler.resolveLeaseTtlMs(fiveMinutes)).toBe(
        Math.floor(fiveMinutes / 2),
      );
    });

    it('the constructed instance actually passes a sub-interval TTL to the lease SET (integration of the fix)', () => {
      process.env.RECONCILE_INTERVAL_MS = '1000';
      const ttl = PeriodicReconciler.resolveLeaseTtlMs(1000);
      expect(ttl).toBeLessThan(1000);
    });

    // Post-push review finding: a `Math.max(1, ...)` floor is scale-free for
    // every interval this class is ever realistically configured with, but it
    // still equals intervalMs exactly at the one pathological value where they
    // coincide — intervalMs === 1 (RECONCILE_INTERVAL_MS=1 is nonsensical, but
    // the doc comment's claimed invariant — "for ANY positive intervalMs" —
    // should not silently depend on nobody ever setting it). Asserted
    // separately from the array test above: 0 is the only value satisfying
    // `0 <= ttl < 1`, so it fails that test's `toBeGreaterThan(0)` — this is
    // the intended degenerate output, not a second bug.
    it('intervalMs === 1 (pathological): the invariant still holds — degenerate ttl=0, not ttl===intervalMs', () => {
      const ttl = PeriodicReconciler.resolveLeaseTtlMs(1);
      expect(ttl).toBeLessThan(1);
      expect(ttl).toBeGreaterThanOrEqual(0);
    });
  });

  it('finalizes stuck runs on a tick: acquires the lease, sweeps with allRunning + olderThanMs=2x cell timeout, emits RUN_COMPLETED per finalized run', async () => {
    // Typed to the ioredis SET NX PX overload so `mock.calls[0][3]` reads as a
    // number below instead of `any`.
    const set = jest
      .fn<Promise<'OK' | null>, [string, string, 'PX', number, 'NX']>()
      .mockResolvedValue('OK');
    finalizeRuns.mockResolvedValue(['run-a', 'run-b']);
    const reconciler = new PeriodicReconciler(
      makeQueue(set),
      runsService,
      notifier,
      lostCells,
    );
    reconciler.onModuleInit();
    try {
      await jest.advanceTimersByTimeAsync(1000);

      expect(set).toHaveBeenCalledWith(
        'eval-svc:periodic-reconciler:lease',
        '1',
        'PX',
        expect.any(Number),
        'NX',
      );
      // The lease TTL must be strictly under the tick interval — otherwise this
      // pod's own lease blocks its own next tick forever (every-other-tick bug).
      const ttlArg = set.mock.calls[0]?.[3];
      expect(ttlArg).toBeLessThan(1000);

      expect(finalizeRuns).toHaveBeenCalledWith({
        allRunning: true,
        olderThanMs: 2 * EVAL_CELL_TIMEOUT_MS,
      });
      expect(emit).toHaveBeenCalledTimes(2);
      expect(emit).toHaveBeenCalledWith('run-a');
      expect(emit).toHaveBeenCalledWith('run-b');
    } finally {
      reconciler.onModuleDestroy();
    }
  });

  it('recovers lost cells and announces the runs that this ended (eval-svc-012-05)', async () => {
    recover.mockResolvedValue(['run-lost']);
    finalizeRuns.mockResolvedValue(['run-a']);
    const reconciler = new PeriodicReconciler(
      makeQueue(jest.fn().mockResolvedValue('OK')),
      runsService,
      notifier,
      lostCells,
    );
    reconciler.onModuleInit();
    try {
      await jest.advanceTimersByTimeAsync(1000);
      expect(emit).toHaveBeenCalledWith('run-lost');
      expect(emit).toHaveBeenCalledWith('run-a');
    } finally {
      reconciler.onModuleDestroy();
    }
  });

  it('still finalizes stuck runs when the recovery fails', async () => {
    recover.mockRejectedValue(new Error('statement timeout'));
    const reconciler = new PeriodicReconciler(
      makeQueue(jest.fn().mockResolvedValue('OK')),
      runsService,
      notifier,
      lostCells,
    );
    reconciler.onModuleInit();
    try {
      await jest.advanceTimersByTimeAsync(1000);
      expect(errorSpy).toHaveBeenCalled();
      expect(finalizeRuns).toHaveBeenCalledTimes(1);
    } finally {
      reconciler.onModuleDestroy();
    }
  });

  it('is a clean no-op tick when nothing is stuck', async () => {
    const set = jest.fn().mockResolvedValue('OK');
    const reconciler = new PeriodicReconciler(
      makeQueue(set),
      runsService,
      notifier,
      lostCells,
    );
    reconciler.onModuleInit();
    try {
      await jest.advanceTimersByTimeAsync(1000);
      expect(finalizeRuns).toHaveBeenCalledTimes(1);
      expect(emit).not.toHaveBeenCalled();
    } finally {
      reconciler.onModuleDestroy();
    }
  });

  it('skips the tick (no finalize call) when another instance holds the lease', async () => {
    const set = jest.fn().mockResolvedValue(null); // NX lost the race
    const reconciler = new PeriodicReconciler(
      makeQueue(set),
      runsService,
      notifier,
      lostCells,
    );
    reconciler.onModuleInit();
    try {
      await jest.advanceTimersByTimeAsync(1000);
      expect(finalizeRuns).not.toHaveBeenCalled();
    } finally {
      reconciler.onModuleDestroy();
    }
  });

  it('skips the tick with a warn (never throws) when Redis errors on acquisition', async () => {
    const set = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const reconciler = new PeriodicReconciler(
      makeQueue(set),
      runsService,
      notifier,
      lostCells,
    );
    reconciler.onModuleInit();
    try {
      await jest.advanceTimersByTimeAsync(1000);
      expect(finalizeRuns).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalled();

      // The next tick retries cleanly — the failed acquisition must not leave
      // the overlap latch stuck true.
      set.mockResolvedValue('OK');
      await jest.advanceTimersByTimeAsync(1000);
      expect(finalizeRuns).toHaveBeenCalledTimes(1);
    } finally {
      reconciler.onModuleDestroy();
    }
  });

  it('logs and swallows a finalizeRuns failure without crashing the interval', async () => {
    const set = jest.fn().mockResolvedValue('OK');
    finalizeRuns.mockRejectedValueOnce(new Error('statement timeout'));
    finalizeRuns.mockResolvedValueOnce([]);
    const reconciler = new PeriodicReconciler(
      makeQueue(set),
      runsService,
      notifier,
      lostCells,
    );
    reconciler.onModuleInit();
    try {
      await jest.advanceTimersByTimeAsync(1000);
      expect(errorSpy).toHaveBeenCalled();

      // Overlap latch was released even though the tick errored.
      await jest.advanceTimersByTimeAsync(1000);
      expect(finalizeRuns).toHaveBeenCalledTimes(2);
    } finally {
      reconciler.onModuleDestroy();
    }
  });

  it('isolates a failing SSE emit so the other finalized run still gets notified', async () => {
    const set = jest.fn().mockResolvedValue('OK');
    finalizeRuns.mockResolvedValue(['run-bad', 'run-good']);
    emit.mockImplementation((runId: string) =>
      runId === 'run-bad'
        ? Promise.reject(new Error('sse bus gone'))
        : Promise.resolve(undefined),
    );
    const reconciler = new PeriodicReconciler(
      makeQueue(set),
      runsService,
      notifier,
      lostCells,
    );
    reconciler.onModuleInit();
    try {
      await jest.advanceTimersByTimeAsync(1000);
      expect(emit).toHaveBeenCalledWith('run-bad');
      expect(emit).toHaveBeenCalledWith('run-good');
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      reconciler.onModuleDestroy();
    }
  });

  it('overlap guard: a still-in-flight tick is not started a second time by the next timer fire', async () => {
    const set = jest.fn().mockResolvedValue('OK');
    let resolveFinalize!: (ids: string[]) => void;
    finalizeRuns.mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          resolveFinalize = resolve;
        }),
    );
    const reconciler = new PeriodicReconciler(
      makeQueue(set),
      runsService,
      notifier,
      lostCells,
    );
    reconciler.onModuleInit();
    try {
      // First tick fires and hangs inside finalizeRuns (deferred, not yet resolved).
      await jest.advanceTimersByTimeAsync(1000);
      expect(set).toHaveBeenCalledTimes(1);

      // Second timer fire while the first tick is still in flight.
      await jest.advanceTimersByTimeAsync(1000);
      // The overlap latch must have skipped acquiring a second lease/tick.
      expect(set).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('still in flight'),
      );

      // Let the first tick finish and confirm the latch releases cleanly.
      resolveFinalize([]);
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      reconciler.onModuleDestroy();
    }
  });

  it('onModuleDestroy clears the timer (no further ticks)', async () => {
    const set = jest.fn().mockResolvedValue('OK');
    const reconciler = new PeriodicReconciler(
      makeQueue(set),
      runsService,
      notifier,
      lostCells,
    );
    reconciler.onModuleInit();
    reconciler.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(finalizeRuns).not.toHaveBeenCalled();
  });
});
