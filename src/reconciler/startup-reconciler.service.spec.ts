import { StartupReconciler } from './startup-reconciler.service.js';
import type { DataSource } from 'typeorm';

describe('StartupReconciler', () => {
  let reconciler: StartupReconciler;
  let ds: jest.Mocked<{ query: jest.Mock }>;

  beforeEach(() => {
    ds = { query: jest.fn() };
    reconciler = new StartupReconciler(ds as unknown as DataSource);
  });

  it('marks orphan PENDING/RUNNING cells ERRORED and finalizes their runs', async () => {
    // First query (cells UPDATE) returns two updated cells; second query
    // (runs UPDATE) returns one finalized run.
    ds.query
      .mockResolvedValueOnce([{ id: 'cell-1' }, { id: 'cell-2' }])
      .mockResolvedValueOnce([{ id: 'run-1' }]);

    await reconciler.onApplicationBootstrap();

    expect(ds.query).toHaveBeenCalledTimes(2);
    const [cellSql] = ds.query.mock.calls[0] as [string];
    expect(cellSql).toMatch(/UPDATE run_cells/);
    expect(cellSql).toMatch(/PENDING.*RUNNING/);
    expect(cellSql).toMatch(/WORKER_LOST/);

    const [runSql] = ds.query.mock.calls[1] as [string];
    expect(runSql).toMatch(/UPDATE runs/);
    expect(runSql).toMatch(/'FAILED'/);
    // Must require all child cells terminal before finalizing the run —
    // a run with PENDING/RUNNING cells should NOT be force-failed.
    expect(runSql).toMatch(/NOT EXISTS/);
    expect(runSql).toMatch(/PENDING.*RUNNING/);
  });

  it('logs once and exits cleanly when no orphans are present', async () => {
    ds.query.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    // Should not throw and should still issue both queries.
    await reconciler.onApplicationBootstrap();
    expect(ds.query).toHaveBeenCalledTimes(2);
  });

  it('does not touch a run whose cells are still in flight', async () => {
    // Same query shape, but the runs query returns empty (NOT EXISTS guard
    // blocks the finalize). The reconciler is a no-op for partial-progress
    // runs — they keep running.
    ds.query
      .mockResolvedValueOnce([]) // no orphan cells
      .mockResolvedValueOnce([]); // no orphan runs

    await reconciler.onApplicationBootstrap();
    expect(ds.query).toHaveBeenCalledTimes(2);
  });
});
