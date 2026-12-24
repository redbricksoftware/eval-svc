import { Logger } from '@nestjs/common';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-cell-status.enum';
import { LostCellRecovery } from './lost-cell-recovery.service.js';

describe('LostCellRecovery (eval-svc-012-05)', () => {
  const cell = (id: string, status: EvalRunCellStatusENUM) => ({
    id,
    runId: `run-of-${id}`,
    provider: EvalProviderENUM.OPENAI,
    attempt: 1,
    status,
  });
  const { PENDING, RUNNING, ERRORED } = EvalRunCellStatusENUM;

  const cells = { find: jest.fn(), update: jest.fn() };
  const queue = { hasLiveCellJob: jest.fn(), requeueCell: jest.fn() };
  const runs = { finalizeRuns: jest.fn() };
  const recovery = new LostCellRecovery(
    cells as never,
    queue as never,
    runs as never,
  );
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.resetAllMocks();
    cells.update.mockResolvedValue({ affected: 1 });
    queue.hasLiveCellJob.mockResolvedValue(false);
    queue.requeueCell.mockResolvedValue(true);
    runs.finalizeRuns.mockImplementation(({ runId }: { runId: string }) =>
      Promise.resolve([runId]),
    );
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  it('gives a PENDING cell without a job a new one', async () => {
    cells.find.mockResolvedValue([cell('a', PENDING)]);
    expect(await recovery.recover()).toEqual([]);
    expect(queue.requeueCell).toHaveBeenCalledWith(
      { cellId: 'a', runId: 'run-of-a', attempt: 1 },
      EvalProviderENUM.OPENAI,
    );
    expect(cells.update).not.toHaveBeenCalled();
  });

  it('ends a RUNNING cell whose job is gone, and its run', async () => {
    cells.find.mockResolvedValue([cell('a', RUNNING)]);
    expect(await recovery.recover()).toEqual(['run-of-a']);
    // Only this attempt, and only if it did not end by itself in between.
    expect(cells.update).toHaveBeenCalledWith(
      { id: 'a', attempt: 1, status: RUNNING },
      expect.objectContaining({ status: ERRORED, errorCode: 'WORKER_LOST' }),
    );
    expect(runs.finalizeRuns).toHaveBeenCalledWith({ runId: 'run-of-a' });
  });

  it('leaves a cell alone that is being worked on', async () => {
    queue.hasLiveCellJob.mockResolvedValue(true);
    cells.find.mockResolvedValue([cell('a', RUNNING)]);
    expect(await recovery.recover()).toEqual([]);
    expect(cells.update).not.toHaveBeenCalled();
  });

  it('does not touch the run of a cell that ended by itself in between', async () => {
    cells.update.mockResolvedValue({ affected: 0 });
    cells.find.mockResolvedValue([cell('a', RUNNING)]);
    expect(await recovery.recover()).toEqual([]);
    expect(runs.finalizeRuns).not.toHaveBeenCalled();
  });

  it('goes on after a cell that it could not recover', async () => {
    queue.requeueCell.mockRejectedValueOnce(new Error('redis'));
    cells.find.mockResolvedValue([cell('a', PENDING), cell('b', RUNNING)]);
    expect(await recovery.recover()).toEqual(['run-of-b']);
    expect(errorSpy).toHaveBeenCalled();
  });
});
