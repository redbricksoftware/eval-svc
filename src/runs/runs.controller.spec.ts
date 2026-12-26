import { firstValueFrom, toArray } from 'rxjs';
import { BadRequestException } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import { EvalRunStatusENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { RunsController } from './runs.controller.js';
import type { RunsService } from './runs.service.js';
import type { RunCellsService } from '../run-cells/run-cells.service.js';
import { SseEventBus } from '../sse/sse-event-bus.js';

function makeRunDto(overrides: Record<string, unknown> = {}) {
  return {
    id: 'run-1',
    status: EvalRunStatusENUM.RUNNING,
    totalCells: 3,
    completedCells: 1,
    passedCells: 1,
    failedCells: 0,
    erroredCells: 0,
    totalCostUsd: 0.42,
    ...overrides,
  };
}

describe('RunsController M4 — SSE snapshot on subscribe', () => {
  let bus: SseEventBus;

  afterEach(() => bus?.onModuleDestroy());

  function build(getById: jest.Mock): RunsController {
    bus = new SseEventBus();
    return new RunsController(
      { getById } as unknown as RunsService,
      {} as unknown as RunCellsService,
      bus,
    );
  }

  it('emits a terminal run as a run.completed snapshot and auto-completes', async () => {
    const getById = jest.fn().mockResolvedValue(
      makeRunDto({
        status: EvalRunStatusENUM.COMPLETED,
        completedCells: 3,
        passedCells: 2,
        failedCells: 1,
      }),
    );
    const controller = build(getById);

    // toArray() resolves only because the terminal snapshot auto-completes.
    const frames = await firstValueFrom(
      controller.events('run-1').pipe(toArray()),
    );

    expect(frames).toHaveLength(1);
    const payload = JSON.parse((frames[0] as { data: string }).data) as Record<
      string,
      unknown
    >;
    expect(payload.type).toBe('run.completed');
    expect(payload.status).toBe(EvalRunStatusENUM.COMPLETED);
    expect(payload.passedCells).toBe(2);
    expect(payload.failedCells).toBe(1);
    expect(payload.totalCostUsd).toBe(0.42);
  });

  it('emits an in-progress run as a run.snapshot frame (does not auto-complete)', async () => {
    const getById = jest
      .fn()
      .mockResolvedValue(makeRunDto({ status: EvalRunStatusENUM.RUNNING }));
    const controller = build(getById);

    const first = await firstValueFrom(controller.events('run-1'));
    const payload = JSON.parse((first as { data: string }).data) as Record<
      string,
      unknown
    >;
    expect(payload.type).toBe('run.snapshot');
    expect(payload.status).toBe(EvalRunStatusENUM.RUNNING);
    expect(payload.completedCells).toBe(1);
  });

  it('opens the stream without a snapshot when the run id is unknown', async () => {
    const getById = jest.fn().mockRejectedValue(new Error('run not found'));
    const controller = build(getById);

    // No snapshot frame; the next live event is the first thing delivered.
    const firstPromise = firstValueFrom(controller.events('missing'));
    // Give the async snapshot fetch a tick to resolve to undefined + wire up.
    await new Promise((r) => setTimeout(r, 5));
    bus.publish('missing', {
      type: 'run.completed',
      data: { runId: 'missing', status: 'COMPLETED' },
    });

    const first = await firstPromise;
    const payload = JSON.parse((first as { data: string }).data) as Record<
      string,
      unknown
    >;
    expect(payload.type).toBe('run.completed');
  });
});

describe('RunsController.getLatestForTestCases — batch input validation', () => {
  function build(getLatestForTestCases: jest.Mock): RunsController {
    return new RunsController(
      { getLatestForTestCases } as unknown as RunsService,
      {} as unknown as RunCellsService,
      {} as unknown as SseEventBus,
    );
  }

  it('forwards a comma-separated list of valid UUIDs to the service', () => {
    const svc = jest.fn().mockResolvedValue([]);
    const controller = build(svc);
    const a = uuidv7();
    const b = uuidv7();

    void controller.getLatestForTestCases(`${a}, ${b}`);

    expect(svc).toHaveBeenCalledWith([a, b]);
  });

  it('400s a non-UUID testCaseId rather than 500ing on a Postgres cast (EVALSVC-BUG-012 / SEC-005)', () => {
    const svc = jest.fn();
    const controller = build(svc);

    expect(() => controller.getLatestForTestCases('not-a-uuid')).toThrow(
      BadRequestException,
    );
    expect(svc).not.toHaveBeenCalled();
  });

  it('400s an over-cap batch (EVALSVC-SEC-005)', () => {
    const svc = jest.fn();
    const controller = build(svc);
    const ids = Array.from({ length: 201 }, () => uuidv7()).join(',');

    expect(() => controller.getLatestForTestCases(ids)).toThrow(
      BadRequestException,
    );
    expect(svc).not.toHaveBeenCalled();
  });

  it('returns an empty result for an absent param without hitting the service', () => {
    const svc = jest.fn().mockResolvedValue([]);
    const controller = build(svc);

    void controller.getLatestForTestCases(undefined);

    expect(svc).toHaveBeenCalledWith([]);
  });
});

describe('RunsController delegation routes', () => {
  it('delegates getById, getCells, getCell, rerunCell, and addCell to services', async () => {
    const runsService = {
      getById: jest.fn().mockResolvedValue({ id: 'run-1' }),
    };
    const runCellsService = {
      listForRun: jest.fn().mockResolvedValue([]),
      getById: jest.fn().mockResolvedValue({ id: 'cell-1' }),
      rerun: jest.fn().mockResolvedValue({ id: 'cell-1' }),
      addCellAndRun: jest.fn().mockResolvedValue({ id: 'cell-2' }),
    };
    const controller = new RunsController(
      runsService as unknown as RunsService,
      runCellsService as unknown as RunCellsService,
      {} as unknown as SseEventBus,
    );

    await controller.getById('run-1');
    expect(runsService.getById).toHaveBeenCalledWith('run-1');

    await controller.getCells('run-1', undefined, undefined, 'gpt-4o-mini');
    expect(runCellsService.listForRun).toHaveBeenCalledWith('run-1', {
      status: undefined,
      provider: undefined,
      modelId: 'gpt-4o-mini',
    });

    await controller.getCell('run-1', 'cell-1');
    expect(runCellsService.getById).toHaveBeenCalledWith('cell-1', 'run-1');

    await controller.rerunCell('run-1', 'cell-1');
    expect(runCellsService.rerun).toHaveBeenCalledWith('cell-1', 'run-1');

    await controller.addCell('run-1', {
      provider: 'OPENAI' as never,
      modelId: 'gpt-4o-mini',
    });
    expect(runCellsService.addCellAndRun).toHaveBeenCalledWith(
      'run-1',
      'OPENAI',
      'gpt-4o-mini',
    );
  });
});
