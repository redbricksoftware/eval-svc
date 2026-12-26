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

  it('disables a test case whose cron schedule is invalid and skips rows missing cron fields', async () => {
    const { service, testCases, runsService } = makeDeps();
    const dueAt = new Date('2026-12-25T13:00:00.000Z');
    testCases.find.mockResolvedValue([
      { id: 'tc-empty', scheduleCron: null, nextScheduledRunAt: dueAt },
      { id: 'tc-bad', scheduleCron: 'not a cron', nextScheduledRunAt: dueAt },
    ]);

    const count = await service.tick(new Date('2026-12-25T13:00:15.000Z'));
    expect(count).toBe(0);
    expect(testCases.update).toHaveBeenCalledWith(
      { id: 'tc-bad' },
      { scheduleEnabled: false, nextScheduledRunAt: null },
    );
    expect(runsService.createForTestCase).not.toHaveBeenCalled();
  });

  describe('resolveTickMs() and lifecycle guards', () => {
    const prevTick = process.env.EVAL_SCHEDULE_TICK_MS;
    const prevEnv = process.env.NODE_ENV;
    const prevDisable = process.env.EVAL_DISABLE_WORKERS;

    afterEach(() => {
      jest.useRealTimers();
      if (prevTick === undefined) delete process.env.EVAL_SCHEDULE_TICK_MS;
      else process.env.EVAL_SCHEDULE_TICK_MS = prevTick;
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
      if (prevDisable === undefined) delete process.env.EVAL_DISABLE_WORKERS;
      else process.env.EVAL_DISABLE_WORKERS = prevDisable;
    });

    it('resolves valid positive EVAL_SCHEDULE_TICK_MS and falls back to 30_000 otherwise', () => {
      delete process.env.EVAL_SCHEDULE_TICK_MS;
      expect(ScheduledEvalService.resolveTickMs()).toBe(30_000);

      process.env.EVAL_SCHEDULE_TICK_MS = '5000';
      expect(ScheduledEvalService.resolveTickMs()).toBe(5_000);

      process.env.EVAL_SCHEDULE_TICK_MS = '0';
      expect(ScheduledEvalService.resolveTickMs()).toBe(30_000);

      process.env.EVAL_SCHEDULE_TICK_MS = 'abc';
      expect(ScheduledEvalService.resolveTickMs()).toBe(30_000);
    });

    it('does not start interval in test mode or when EVAL_DISABLE_WORKERS=true', () => {
      jest.useFakeTimers();
      const { service } = makeDeps();
      process.env.NODE_ENV = 'test';
      service.onModuleInit();
      expect(jest.getTimerCount()).toBe(0);

      process.env.NODE_ENV = 'production';
      process.env.EVAL_DISABLE_WORKERS = 'true';
      service.onModuleInit();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('starts interval, acquires Redis lease, ticks, and cleans up on destroy', async () => {
      jest.useFakeTimers();
      process.env.NODE_ENV = 'production';
      delete process.env.EVAL_DISABLE_WORKERS;
      process.env.EVAL_SCHEDULE_TICK_MS = '1000';

      const setMock = jest.fn().mockResolvedValue('OK');
      const testCases = {
        find: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      };
      const runsService = {
        hasActiveRun: jest.fn(),
        createForTestCase: jest.fn(),
      };
      const finalizeQueue = {
        getBackend: () => ({ client: Promise.resolve({ set: setMock }) }),
      };
      const service = new ScheduledEvalService(
        testCases as never,
        runsService as never,
        finalizeQueue as never,
      );

      service.onModuleInit();
      expect(jest.getTimerCount()).toBe(1);

      await jest.advanceTimersByTimeAsync(1_050);
      expect(setMock).toHaveBeenCalledTimes(1);
      expect(testCases.find).toHaveBeenCalledTimes(1);

      service.onModuleDestroy();
      expect(jest.getTimerCount()).toBe(0);
    });

    it('skips tick when Redis lease is not acquired or unavailable, and handles tick error', async () => {
      jest.useFakeTimers();
      process.env.NODE_ENV = 'production';
      delete process.env.EVAL_DISABLE_WORKERS;
      process.env.EVAL_SCHEDULE_TICK_MS = '1000';

      const setMock = jest
        .fn()
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error('redis down'))
        .mockResolvedValueOnce('OK');
      const testCases = {
        find: jest.fn().mockRejectedValue(new Error('db down')),
        update: jest.fn(),
      };
      const finalizeQueue = {
        getBackend: () => ({ client: Promise.resolve({ set: setMock }) }),
      };
      const service = new ScheduledEvalService(
        testCases as never,
        {} as never,
        finalizeQueue as never,
      );

      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(1_050); // lease null -> skip
      expect(testCases.find).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(1_000); // lease throws -> skip
      expect(testCases.find).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(1_000); // lease OK, tick throws -> caught
      expect(testCases.find).toHaveBeenCalledTimes(1);

      service.onModuleDestroy();
    });
  });
});
