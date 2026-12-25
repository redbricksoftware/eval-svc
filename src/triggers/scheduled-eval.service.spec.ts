import { EvalRunKindENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { ScheduledEvalService } from './scheduled-eval.service.js';

describe('ScheduledEvalService', () => {
  function makeDeps() {
    const testCases = {
      find: jest.fn(),
      update: jest.fn(),
    };
    const runsService = {
      hasActiveRun: jest.fn().mockResolvedValue(false),
      createForTestCase: jest.fn().mockResolvedValue({ runId: 'run-1' }),
    };
    const finalizeQueue = {
      getBackend: () => ({
        client: Promise.resolve({
          set: jest.fn().mockResolvedValue('OK'),
        }),
      }),
    };
    const service = new ScheduledEvalService(
      testCases as never,
      runsService as never,
      finalizeQueue as never,
    );
    return { service, testCases, runsService };
  }

  it('triggers a SCHEDULED run and advances nextScheduledRunAt for a due test case', async () => {
    const { service, testCases, runsService } = makeDeps();
    const dueAt = new Date('2026-12-25T13:00:00.000Z');
    const now = new Date('2026-12-25T13:00:15.000Z');
    testCases.find.mockResolvedValue([
      {
        id: 'tc-1',
        scheduleCron: '0 * * * *',
        nextScheduledRunAt: dueAt,
      },
    ]);
    testCases.update.mockResolvedValue({ affected: 1 });

    const count = await service.tick(now);

    expect(count).toBe(1);
    expect(testCases.update).toHaveBeenCalledWith(
      { id: 'tc-1', nextScheduledRunAt: dueAt },
      { nextScheduledRunAt: new Date('2026-12-25T14:00:00.000Z') },
    );
    expect(runsService.createForTestCase).toHaveBeenCalledWith(
      'tc-1',
      null,
      EvalRunKindENUM.SCHEDULED,
    );
  });

  it('skips when another worker already claimed the schedule slot', async () => {
    const { service, testCases, runsService } = makeDeps();
    testCases.find.mockResolvedValue([
      {
        id: 'tc-1',
        scheduleCron: '0 * * * *',
        nextScheduledRunAt: new Date('2026-12-25T13:00:00.000Z'),
      },
    ]);
    testCases.update.mockResolvedValue({ affected: 0 });

    expect(await service.tick(new Date('2026-12-25T13:00:15.000Z'))).toBe(0);
    expect(runsService.createForTestCase).not.toHaveBeenCalled();
  });

  it('skips creating a run when a previous run is still active', async () => {
    const { service, testCases, runsService } = makeDeps();
    testCases.find.mockResolvedValue([
      {
        id: 'tc-1',
        scheduleCron: '0 * * * *',
        nextScheduledRunAt: new Date('2026-12-25T13:00:00.000Z'),
      },
    ]);
    testCases.update.mockResolvedValue({ affected: 1 });
    runsService.hasActiveRun.mockResolvedValue(true);

    expect(await service.tick(new Date('2026-12-25T13:00:15.000Z'))).toBe(0);
    expect(runsService.createForTestCase).not.toHaveBeenCalled();
  });

  it('continues processing remaining due test cases when one fails', async () => {
    const { service, testCases, runsService } = makeDeps();
    const dueAt = new Date('2026-12-25T13:00:00.000Z');
    testCases.find.mockResolvedValue([
      { id: 'tc-fail', scheduleCron: '0 * * * *', nextScheduledRunAt: dueAt },
      { id: 'tc-ok', scheduleCron: '0 * * * *', nextScheduledRunAt: dueAt },
    ]);
    testCases.update.mockResolvedValue({ affected: 1 });
    runsService.createForTestCase
      .mockRejectedValueOnce(new Error('ceiling exceeded'))
      .mockResolvedValueOnce({ runId: 'run-2' });

    expect(await service.tick(new Date('2026-12-25T13:00:15.000Z'))).toBe(1);
    expect(runsService.createForTestCase).toHaveBeenCalledTimes(2);
  });
});
