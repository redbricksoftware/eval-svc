import { Logger } from '@nestjs/common';
import {
  StartupReconciler,
  setDeferStartupReconciler,
} from './startup-reconciler.service.js';
import type { BullRegistrar } from '@nestjs/bullmq';
import type { DataSource, EntityManager } from 'typeorm';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import type { EvalCellQueueService } from '../workers/eval-cell-queue.service.js';
import type { RunsService } from '../runs/runs.service.js';
import type { RunCompletedNotifier } from './run-completed-notifier.service.js';

/**
 * Build a DataSource whose .transaction(cb) runs cb with a manager whose
 * .query is the supplied mock, so the test can drive the in-txn SQL sequence:
 *   call 0 → SELECT pending cells
 *   call 1 → UPDATE run_cells (RUNNING → ERRORED) RETURNING id
 * Run finalization is delegated to RunsService.finalizeRuns (mocked below), so
 * it no longer issues a third manager.query here.
 */
function makeDataSource(managerQuery: jest.Mock): {
  ds: DataSource;
  manager: EntityManager;
} {
  const manager = { query: managerQuery } as unknown as EntityManager;
  const ds = {
    transaction: (cb: (m: EntityManager) => Promise<unknown>) => cb(manager),
  } as unknown as DataSource;
  return { ds, manager };
}

describe('StartupReconciler (M3)', () => {
  let requeueCell: jest.Mock;
  let queueService: EvalCellQueueService;
  let finalizeRuns: jest.Mock;
  let runsService: RunsService;
  let emit: jest.Mock;
  let notifier: RunCompletedNotifier;
  let register: jest.Mock;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    requeueCell = jest.fn().mockResolvedValue(true);
    queueService = { requeueCell } as unknown as EvalCellQueueService;
    // Default: no runs finalized. Individual tests override the resolved ids.
    finalizeRuns = jest.fn().mockResolvedValue([]);
    runsService = { finalizeRuns } as unknown as RunsService;
    emit = jest.fn().mockResolvedValue(undefined);
    notifier = { emit } as unknown as RunCompletedNotifier;
    register = jest.fn();
    // Silence (and capture) the best-effort error logs the 1-3 tests trigger.
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    setDeferStartupReconciler(false);
    jest.restoreAllMocks();
  });

  function makeReconciler(ds: DataSource): StartupReconciler {
    return new StartupReconciler(ds, queueService, runsService, notifier, {
      register,
    } as unknown as BullRegistrar);
  }

  it('ERRORS only RUNNING cells (not PENDING) and re-enqueues PENDING cells', async () => {
    const managerQuery = jest
      .fn()
      // SELECT pending cells
      .mockResolvedValueOnce([
        {
          id: 'cell-pending-1',
          runId: 'run-1',
          provider: EvalProviderENUM.ANTHROPIC,
          attempt: 0,
        },
        {
          id: 'cell-pending-2',
          runId: 'run-1',
          provider: EvalProviderENUM.OPENAI,
          attempt: 0,
        },
      ])
      // UPDATE run_cells RUNNING → ERRORED
      .mockResolvedValueOnce([{ id: 'cell-running-1' }]);
    const { ds } = makeDataSource(managerQuery);
    const reconciler = makeReconciler(ds);

    await reconciler.onApplicationBootstrap();

    // The cell UPDATE must target RUNNING ONLY (not PENDING).
    const cellUpdateSql = (managerQuery.mock.calls[1] as [string])[0];
    expect(cellUpdateSql).toMatch(/UPDATE run_cells/);
    expect(cellUpdateSql).toMatch(/WHERE status = 'RUNNING'/);
    expect(cellUpdateSql).not.toMatch(/status IN \('PENDING','RUNNING'\)/);
    expect(cellUpdateSql).toMatch(/WORKER_LOST/);

    // Both PENDING cells re-enqueued with their own provider.
    expect(requeueCell).toHaveBeenCalledTimes(2);
    expect(requeueCell).toHaveBeenCalledWith(
      { cellId: 'cell-pending-1', runId: 'run-1', attempt: 0 },
      EvalProviderENUM.ANTHROPIC,
    );
    expect(requeueCell).toHaveBeenCalledWith(
      { cellId: 'cell-pending-2', runId: 'run-1', attempt: 0 },
      EvalProviderENUM.OPENAI,
    );
  });

  it('defers recovery until start() when setDeferStartupReconciler(true) is set, and start() is idempotent', async () => {
    setDeferStartupReconciler(true);
    const managerQuery = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const { ds } = makeDataSource(managerQuery);
    const reconciler = makeReconciler(ds);

    await reconciler.onApplicationBootstrap();
    expect(managerQuery).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();

    await reconciler.start();
    expect(managerQuery).toHaveBeenCalledTimes(2);
    expect(register).toHaveBeenCalledTimes(1);

    await reconciler.start();
    expect(managerQuery).toHaveBeenCalledTimes(2);
    expect(register).toHaveBeenCalledTimes(1);
  });

  it('finalizes RUNNING orphan runs via RunsService.finalizeRuns inside the boot txn (shared source of truth)', async () => {
    const managerQuery = jest
      .fn()
      .mockResolvedValueOnce([]) // no pending cells
      .mockResolvedValueOnce([{ id: 'cell-running-1' }]); // one RUNNING → ERRORED
    const { ds, manager } = makeDataSource(managerQuery);
    const reconciler = makeReconciler(ds);

    await reconciler.onApplicationBootstrap();

    // startuprecon-1-2: finalization is NOT re-implemented inline; it delegates
    // to the ONE shared method, scoped to every RUNNING run, run against THIS
    // transaction's manager so it commits atomically with the cell-ERROR write.
    expect(finalizeRuns).toHaveBeenCalledTimes(1);
    expect(finalizeRuns).toHaveBeenCalledWith({ allRunning: true }, manager);
    // No PENDING cells → nothing re-enqueued.
    expect(requeueCell).not.toHaveBeenCalled();
  });

  it('startuprecon-1-2: emits a RUN_COMPLETED notification (post-commit) for each finalized run via the shared RunCompletedNotifier', async () => {
    const managerQuery = jest
      .fn()
      .mockResolvedValueOnce([]) // no pending cells
      .mockResolvedValueOnce([]); // no RUNNING cells
    finalizeRuns.mockResolvedValue(['run-2']);
    const { ds } = makeDataSource(managerQuery);
    const reconciler = makeReconciler(ds);

    await reconciler.onApplicationBootstrap();

    // The SSE payload shape itself is RunCompletedNotifier's own contract
    // (run-completed-notifier.service.spec.ts) — this only proves the
    // reconciler delegates to it instead of re-implementing the emit.
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('run-2');
  });

  it('runs the cell-ERROR + finalize writes inside a single transaction', async () => {
    let txnUsed = false;
    const managerQuery = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const manager = { query: managerQuery } as unknown as EntityManager;
    const ds = {
      transaction: (cb: (m: EntityManager) => Promise<unknown>) => {
        txnUsed = true;
        return cb(manager);
      },
    } as unknown as DataSource;
    const reconciler = makeReconciler(ds);

    await reconciler.onApplicationBootstrap();

    expect(txnUsed).toBe(true);
    // Two in-txn queries (SELECT pending, UPDATE errored); finalize delegates.
    expect(managerQuery).toHaveBeenCalledTimes(2);
    expect(finalizeRuns).toHaveBeenCalledWith({ allRunning: true }, manager);
  });

  it('is a clean no-op when there are no orphan rows', async () => {
    const managerQuery = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const { ds } = makeDataSource(managerQuery);
    const reconciler = makeReconciler(ds);

    await expect(reconciler.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(requeueCell).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  // A worker that runs already may have set a cell to RUNNING itself.
  describe('the workers start after the recovery (eval-svc-005-01)', () => {
    it('when it is done', async () => {
      const managerQuery = jest.fn().mockResolvedValue([]);
      emit.mockImplementation(() => {
        expect(register).not.toHaveBeenCalled();
        return Promise.resolve();
      });
      finalizeRuns.mockResolvedValue(['run-2']);
      await makeReconciler(
        makeDataSource(managerQuery).ds,
      ).onApplicationBootstrap();
      expect(emit).toHaveBeenCalled();
      expect(register).toHaveBeenCalledTimes(1);
    });

    it('also when it failed', async () => {
      const ds = {
        transaction: () => Promise.reject(new Error('connection terminated')),
      } as unknown as DataSource;
      await makeReconciler(ds).onApplicationBootstrap();
      expect(register).toHaveBeenCalledTimes(1);
    });
  });

  // startuprecon-1-3: recovery is best-effort. A transient failure during
  // recovery must be logged and swallowed so onApplicationBootstrap RESOLVES
  // and NestJS still boots the service (a later restart retries).
  describe('error isolation (startuprecon-1-3)', () => {
    it('does NOT reject the bootstrap hook when the transaction throws (a transient DB error)', async () => {
      const ds = {
        transaction: () => Promise.reject(new Error('connection terminated')),
      } as unknown as DataSource;
      const reconciler = makeReconciler(ds);

      // Resolves (service boots), never rethrows.
      await expect(
        reconciler.onApplicationBootstrap(),
      ).resolves.toBeUndefined();
      // A structured error was logged, not swallowed silently.
      expect(errorSpy).toHaveBeenCalled();
    });

    it('isolates a failing re-enqueue so the other PENDING cells still enqueue and the hook resolves', async () => {
      const managerQuery = jest
        .fn()
        .mockResolvedValueOnce([
          {
            id: 'cell-bad',
            runId: 'run-1',
            provider: EvalProviderENUM.ANTHROPIC,
            attempt: 0,
          },
          {
            id: 'cell-good',
            runId: 'run-1',
            provider: EvalProviderENUM.OPENAI,
            attempt: 0,
          },
        ])
        .mockResolvedValueOnce([]);
      requeueCell.mockRejectedValueOnce(new Error('redis unavailable'));
      const { ds } = makeDataSource(managerQuery);
      const reconciler = makeReconciler(ds);

      await expect(
        reconciler.onApplicationBootstrap(),
      ).resolves.toBeUndefined();
      // Both cells were attempted — the first threw, the second still enqueued.
      expect(requeueCell).toHaveBeenCalledTimes(2);
      expect(requeueCell).toHaveBeenCalledWith(
        { cellId: 'cell-good', runId: 'run-1', attempt: 0 },
        EvalProviderENUM.OPENAI,
      );
      expect(errorSpy).toHaveBeenCalled();
    });

    it('isolates a failing SSE emit so the hook still resolves (the run is already finalized in the DB)', async () => {
      const managerQuery = jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      finalizeRuns.mockResolvedValue(['run-a', 'run-b']);
      emit
        .mockRejectedValueOnce(new Error('read replica lag'))
        .mockResolvedValueOnce(undefined);
      const { ds } = makeDataSource(managerQuery);
      const reconciler = makeReconciler(ds);

      await expect(
        reconciler.onApplicationBootstrap(),
      ).resolves.toBeUndefined();
      // run-a's emit threw; run-b's still fired.
      expect(emit).toHaveBeenCalledTimes(2);
      expect(emit).toHaveBeenCalledWith('run-a');
      expect(emit).toHaveBeenCalledWith('run-b');
      expect(errorSpy).toHaveBeenCalled();
    });
  });
});
