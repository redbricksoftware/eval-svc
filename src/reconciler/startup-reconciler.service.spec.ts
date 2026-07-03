import { StartupReconciler } from './startup-reconciler.service.js';
import type { DataSource, EntityManager } from 'typeorm';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import type { EvalCellQueueService } from '../workers/eval-cell-queue.service.js';

/**
 * Build a DataSource whose .transaction(cb) runs cb with a manager whose
 * .query is the supplied mock, so the test can drive the in-txn SQL sequence:
 *   call 0 → SELECT pending cells
 *   call 1 → UPDATE run_cells (RUNNING → ERRORED) RETURNING id
 *   call 2 → UPDATE runs (force-FAIL terminal runs) RETURNING id
 */
function makeDataSource(managerQuery: jest.Mock): {
  ds: DataSource;
  managerQuery: jest.Mock;
} {
  const manager = { query: managerQuery } as unknown as EntityManager;
  const ds = {
    transaction: (cb: (m: EntityManager) => Promise<unknown>) => cb(manager),
  } as unknown as DataSource;
  return { ds, managerQuery };
}

describe('StartupReconciler (M3)', () => {
  let enqueueCell: jest.Mock;
  let queueService: EvalCellQueueService;

  beforeEach(() => {
    enqueueCell = jest.fn().mockResolvedValue(undefined);
    queueService = { enqueueCell } as unknown as EvalCellQueueService;
  });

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
      .mockResolvedValueOnce([{ id: 'cell-running-1' }])
      // UPDATE runs (force-FAIL) — none, the run still has pending cells
      .mockResolvedValueOnce([]);
    const { ds } = makeDataSource(managerQuery);
    const reconciler = new StartupReconciler(ds, queueService);

    await reconciler.onApplicationBootstrap();

    // The cell UPDATE must target RUNNING ONLY (not PENDING).
    const cellUpdateSql = (managerQuery.mock.calls[1] as [string])[0];
    expect(cellUpdateSql).toMatch(/UPDATE run_cells/);
    expect(cellUpdateSql).toMatch(/WHERE status = 'RUNNING'/);
    expect(cellUpdateSql).not.toMatch(/status IN \('PENDING','RUNNING'\)/);
    expect(cellUpdateSql).toMatch(/WORKER_LOST/);

    // Both PENDING cells re-enqueued with their own provider.
    expect(enqueueCell).toHaveBeenCalledTimes(2);
    expect(enqueueCell).toHaveBeenCalledWith(
      { cellId: 'cell-pending-1', runId: 'run-1', attempt: 0 },
      EvalProviderENUM.ANTHROPIC,
    );
    expect(enqueueCell).toHaveBeenCalledWith(
      { cellId: 'cell-pending-2', runId: 'run-1', attempt: 0 },
      EvalProviderENUM.OPENAI,
    );
  });

  it('finalizes only runs whose cells are all terminal (NOT EXISTS guard)', async () => {
    const managerQuery = jest
      .fn()
      .mockResolvedValueOnce([]) // no pending cells
      .mockResolvedValueOnce([{ id: 'cell-running-1' }]) // one RUNNING → ERRORED
      .mockResolvedValueOnce([{ id: 'run-2' }]); // run-2 finalized
    const { ds } = makeDataSource(managerQuery);
    const reconciler = new StartupReconciler(ds, queueService);

    await reconciler.onApplicationBootstrap();

    const runSql = (managerQuery.mock.calls[2] as [string])[0];
    expect(runSql).toMatch(/UPDATE runs/);
    expect(runSql).toMatch(/'FAILED'/);
    expect(runSql).toMatch(/NOT EXISTS/);
    expect(runSql).toMatch(/status IN \('PENDING','RUNNING'\)/);
    // No PENDING cells → nothing re-enqueued.
    expect(enqueueCell).not.toHaveBeenCalled();
  });

  it("EVALSVC-BUG-005: mirrors finalize()'s CASE (FAILED only when erroredCells===totalCells, else COMPLETED) instead of force-FAILing unconditionally", async () => {
    const managerQuery = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'cell-running-1' }])
      .mockResolvedValueOnce([{ id: 'run-2' }]);
    const { ds } = makeDataSource(managerQuery);
    const reconciler = new StartupReconciler(ds, queueService);

    await reconciler.onApplicationBootstrap();

    const runSql = (managerQuery.mock.calls[2] as [string])[0];
    // Pre-fix, this statement was a bare `SET status = 'FAILED'::...` with no
    // conditional — every run matching the NOT EXISTS guard was force-FAILed
    // regardless of how many of its cells actually PASSED. The fixed query
    // computes erroredCells/failedCells/passedCells from run_cells and only
    // sets FAILED when ALL terminal cells are ERRORED, else COMPLETED —
    // exactly runs.service.ts finalize()'s contract.
    expect(runSql).toMatch(/CASE/);
    expect(runSql).toMatch(
      /WHEN agg\."erroredCells" > 0 AND agg\."erroredCells" = r\."totalCells" THEN 'FAILED'/,
    );
    expect(runSql).toMatch(/ELSE 'COMPLETED'/);
  });

  it('runs the cell + run writes inside a single transaction', async () => {
    let txnUsed = false;
    const managerQuery = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const manager = { query: managerQuery } as unknown as EntityManager;
    const ds = {
      transaction: (cb: (m: EntityManager) => Promise<unknown>) => {
        txnUsed = true;
        return cb(manager);
      },
    } as unknown as DataSource;
    const reconciler = new StartupReconciler(ds, queueService);

    await reconciler.onApplicationBootstrap();

    expect(txnUsed).toBe(true);
    expect(managerQuery).toHaveBeenCalledTimes(3);
  });

  it('is a clean no-op when there are no orphan rows', async () => {
    const managerQuery = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const { ds } = makeDataSource(managerQuery);
    const reconciler = new StartupReconciler(ds, queueService);

    await expect(reconciler.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(enqueueCell).not.toHaveBeenCalled();
  });
});
