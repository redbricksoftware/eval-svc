import { BadRequestException, NotFoundException } from '@nestjs/common';
import { EvalRunStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-status.enum';
import { EvalRunKindENUM } from '@kineticflux/shared-dto/enums/eval-run-kind.enum';
import { EvalTypeENUM } from '@kineticflux/shared-dto/enums/eval-type.enum';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { RunsService } from './runs.service.js';
import { TestCasesService } from '../test-cases/test-cases.service.js';
import { EvalCellQueueService } from '../workers/eval-cell-queue.service.js';
import {
  DryRunCostGuard,
  DryRunCostGuardError,
} from '../costCalculator/dry-run-cost-guard.js';

function makeRunEntity(overrides: Record<string, unknown> = {}) {
  return {
    id: 'run-1',
    testCaseId: 'tc-1',
    testCaseSnapshot: {},
    kind: EvalRunKindENUM.MANUAL,
    triggeredByUserId: 'user-1',
    status: EvalRunStatusENUM.PENDING,
    totalCells: 2,
    completedCells: 1,
    passedCells: 1,
    failedCells: 0,
    erroredCells: 0,
    totalCostUsd: 0,
    startedAt: null,
    completedAt: null,
    createdAt: new Date('2026-05-22'),
    ...overrides,
  };
}

const makeTestCase = () => ({
  id: 'tc-1',
  name: 'my-test',
  systemPrompt: 'sp',
  userPrompt: 'up',
  inputData: 'id',
  evalType: EvalTypeENUM.JSON_EXACT,
  expectedJson: { a: 1 },
  evalPrompt: null,
  models: [
    { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
    { provider: EvalProviderENUM.OPENAI, modelId: 'gpt-4' },
  ],
  tags: [],
  enabled: true,
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-05-22T00:00:00.000Z',
  updatedAt: '2026-05-22T00:00:00.000Z',
});

describe('RunsService', () => {
  let service: RunsService;
  let runsRepo: jest.Mocked<{
    findOne: jest.Mock;
    update: jest.Mock;
    createQueryBuilder: jest.Mock;
    manager: { transaction: jest.Mock };
    query: jest.Mock;
  }>;
  let cellsRepo: jest.Mocked<{ find: jest.Mock; save: jest.Mock }>;
  let testCasesService: jest.Mocked<Pick<TestCasesService, 'findById'>>;
  let queueService: jest.Mocked<
    Pick<EvalCellQueueService, 'enqueueCell' | 'removeFinalizeJob'>
  >;
  let costGuard: jest.Mocked<
    Pick<DryRunCostGuard, 'assertEstimateUnderCeiling'>
  >;

  beforeEach(() => {
    const mockManager = {
      create: jest.fn((_: unknown, data: unknown) => data),
      save: jest.fn(),
      findOne: jest.fn(),
    };
    runsRepo = {
      findOne: jest.fn(),
      update: jest.fn(),
      createQueryBuilder: jest.fn(),
      manager: {
        transaction: jest
          .fn()
          .mockImplementation((fn: (em: unknown) => unknown) =>
            fn(mockManager),
          ),
      },
      query: jest.fn(),
    };
    cellsRepo = {
      find: jest.fn().mockResolvedValue([
        {
          id: 'cell-1',
          runId: 'run-1',
          provider: EvalProviderENUM.ANTHROPIC,
          attempt: 0,
        },
        {
          id: 'cell-2',
          runId: 'run-1',
          provider: EvalProviderENUM.OPENAI,
          attempt: 0,
        },
      ]),
      save: jest.fn(),
    };
    testCasesService = {
      findById: jest.fn().mockResolvedValue(makeTestCase()),
    };
    queueService = {
      enqueueCell: jest.fn().mockResolvedValue(undefined),
      removeFinalizeJob: jest.fn().mockResolvedValue(undefined),
    };
    costGuard = {
      assertEstimateUnderCeiling: jest.fn().mockResolvedValue(undefined),
    };

    service = new RunsService(
      runsRepo as never,
      cellsRepo as never,
      testCasesService as never,
      queueService as never,
      costGuard as never,
    );
  });

  describe('createForTestCase', () => {
    it('saves a run and enqueues cells', async () => {
      const result = await service.createForTestCase('tc-1', 'user-1');
      expect(result.runId).toBeTruthy();
      expect(queueService.enqueueCell).toHaveBeenCalledTimes(2);
    });

    it('throws NotFoundException when test case not found', async () => {
      testCasesService.findById.mockRejectedValue(
        new NotFoundException('not found'),
      );
      await expect(service.createForTestCase('bad-id', null)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('runs the cost-ceiling guard once per model before persisting', async () => {
      await service.createForTestCase('tc-1', 'user-1');
      // makeTestCase() has 2 models
      expect(costGuard.assertEstimateUnderCeiling).toHaveBeenCalledTimes(2);
    });

    it('refuses to persist when the estimate exceeds the hard ceiling', async () => {
      costGuard.assertEstimateUnderCeiling.mockRejectedValue(
        new DryRunCostGuardError(99, 0.0001),
      );
      await expect(service.createForTestCase('tc-1', 'user-1')).rejects.toThrow(
        DryRunCostGuardError,
      );
      // Nothing enqueued — refused before the transaction.
      expect(queueService.enqueueCell).not.toHaveBeenCalled();
    });
  });

  describe('getById', () => {
    it('returns DTO when run exists', async () => {
      runsRepo.findOne.mockResolvedValue(makeRunEntity());
      const run = await service.getById('run-1');
      expect(run.id).toBe('run-1');
      expect(run.status).toBe(EvalRunStatusENUM.PENDING);
    });

    it('throws NotFoundException when run missing', async () => {
      runsRepo.findOne.mockResolvedValue(null);
      await expect(service.getById('missing')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('getLatestForTestCases (batch)', () => {
    it('returns [] without touching the DB when ids is empty', async () => {
      const result = await service.getLatestForTestCases([]);
      expect(result).toEqual([]);
      expect(runsRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('issues a single DISTINCT ON query and maps rows to DTOs', async () => {
      const rows = [
        makeRunEntity({ id: 'run-a', testCaseId: 'tc-a' }),
        makeRunEntity({ id: 'run-b', testCaseId: 'tc-b' }),
      ];
      const qb = {
        distinctOn: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(rows),
      };
      runsRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.getLatestForTestCases(['tc-a', 'tc-b']);

      // Exactly one query — not one per id (the N+1 we are eliminating).
      expect(runsRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      // DISTINCT ON the test case so we get one (latest) row per test case.
      expect(qb.distinctOn).toHaveBeenCalledWith(['r.testCaseId']);
      // Ordered so DISTINCT ON keeps the newest run per test case.
      expect(qb.orderBy).toHaveBeenCalledWith('r.testCaseId', 'ASC');
      expect(qb.addOrderBy).toHaveBeenCalledWith('r.createdAt', 'DESC');
      expect(result).toHaveLength(2);
      expect(result.map((r) => r.id)).toEqual(['run-a', 'run-b']);
      expect(result[0].testCaseId).toBe('tc-a');
    });

    it('de-duplicates ids before querying', async () => {
      const qb = {
        distinctOn: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([]),
      };
      runsRepo.createQueryBuilder.mockReturnValue(qb);

      await service.getLatestForTestCases(['tc-a', 'tc-a', 'tc-b']);

      const [, params] = qb.where.mock.calls[0] as [
        string,
        { testCaseIds: string[] },
      ];
      expect(params.testCaseIds).toEqual(['tc-a', 'tc-b']);
    });
  });

  describe('listForTestCase cursor validation (L3)', () => {
    function makeListQb(rows: unknown[]) {
      return {
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(rows),
      };
    }

    it('accepts a well-formed base64 createdAt cursor', async () => {
      const qb = makeListQb([]);
      runsRepo.createQueryBuilder.mockReturnValue(qb);
      const cursor = Buffer.from(
        new Date('2026-05-22T10:00:00.000Z').toISOString(),
      ).toString('base64');

      await service.listForTestCase('tc-1', { cursor });

      expect(qb.andWhere).toHaveBeenCalledWith(
        'r."createdAt" < :cursor',
        expect.objectContaining({ cursor: '2026-05-22T10:00:00.000Z' }),
      );
    });

    it('rejects a non-base64 cursor with BadRequestException', async () => {
      runsRepo.createQueryBuilder.mockReturnValue(makeListQb([]));
      await expect(
        service.listForTestCase('tc-1', { cursor: '!!!not base64!!!' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects base64 of a non-date with BadRequestException', async () => {
      runsRepo.createQueryBuilder.mockReturnValue(makeListQb([]));
      const cursor = Buffer.from('hello world').toString('base64');
      await expect(
        service.listForTestCase('tc-1', { cursor }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('finalize', () => {
    // Counter-drift fix: finalize now recomputes all counters from run_cells
    // aggregation instead of relying on incremental worker deltas. This makes
    // it safe for per-cell reruns where the worker may have double-counted.

    it('issues a single UPDATE … FROM (SELECT agg) query', async () => {
      runsRepo.query.mockResolvedValue([]);
      await service.finalize('run-1');
      expect(runsRepo.query).toHaveBeenCalledTimes(1);
      const [sql] = runsRepo.query.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain('UPDATE runs');
      expect(sql).toContain('FROM (');
      expect(sql).toContain('run_cells');
      expect(sql).toContain('COUNT(*)');
      // Should not use the old two-step path
      expect(runsRepo.update).not.toHaveBeenCalled();
    });

    it('passes FAILED as $2 and COMPLETED as $3 (correct positional order)', async () => {
      runsRepo.query.mockResolvedValue([]);
      await service.finalize('run-1');
      const [, params] = runsRepo.query.mock.calls[0] as [
        string,
        [string, string, string],
      ];
      expect(params[0]).toBe('run-1'); // $1 = id
      expect(params[1]).toBe(EvalRunStatusENUM.FAILED); // $2 = FAILED branch
      expect(params[2]).toBe(EvalRunStatusENUM.COMPLETED); // $3 = ELSE branch
    });

    it('returns without error even if query returns nothing (run not found)', async () => {
      runsRepo.query.mockResolvedValue([]);
      await expect(service.finalize('missing')).resolves.not.toThrow();
    });

    it('guards the terminal transition behind a NOT EXISTS pending/running check (eval-svc-04-F3)', async () => {
      runsRepo.query.mockResolvedValue([]);
      await service.finalize('run-1');
      const [sql] = runsRepo.query.mock.calls[0] as [string, unknown[]];
      // Defense-in-depth: an out-of-order finalize must NOT flip a run terminal
      // while a cell is still PENDING/RUNNING.
      expect(sql).toContain('NOT EXISTS');
      expect(sql).toContain('PENDING');
      expect(sql).toContain('RUNNING');
    });
  });

  describe('resetForRerun', () => {
    it('resets completed/passed/failed/errored counters to 0 and status to RUNNING', async () => {
      runsRepo.update.mockResolvedValue({ affected: 1 });
      await service.resetForRerun('run-1');
      expect(runsRepo.update).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          status: EvalRunStatusENUM.RUNNING,
          completedCells: 0,
          passedCells: 0,
          failedCells: 0,
          erroredCells: 0,
          completedAt: null,
        }),
      );
    });

    it('does NOT touch totalCells (shape of run, not cumulative)', async () => {
      runsRepo.update.mockResolvedValue({ affected: 1 });
      await service.resetForRerun('run-1');
      const [, updatePayload] = runsRepo.update.mock.calls[0] as [
        string,
        Record<string, unknown>,
      ];
      expect(updatePayload).not.toHaveProperty('totalCells');
    });

    // H1 finalize-leg rerun-dedup fix: when a run previously completed within
    // the finalize job's removeOnComplete retention window (1h), BullMQ still
    // holds `finalize-${runId}` in the completed set. The rerun's cell completes,
    // calls enqueueRunFinalize, and BullMQ dedupes against the retained completed
    // job → finalize NEVER re-runs → run stuck RUNNING indefinitely.
    //
    // Fix: resetForRerun must remove the stale retained finalize job before the
    // rerun proceeds. queue.remove() on a non-existent job is a safe no-op.
    it('removes the retained finalize job so the rerun completion can re-trigger finalize (H1 finalize leg)', async () => {
      runsRepo.update.mockResolvedValue({ affected: 1 });
      await service.resetForRerun('run-rerun');
      expect(queueService.removeFinalizeJob).toHaveBeenCalledWith('run-rerun');
    });
  });

  describe('counter-drift regression: per-cell rerun should not double-count', () => {
    // Simulates the sequence:
    //   1. Full run completes (2 cells FAILED) → counters reach totalCells=2, completedCells=2, failedCells=2
    //   2. Per-cell rerun: resetForRerun zeros the counters
    //   3. Worker runs the single cell, increments completedCells+1 / failedCells+1
    //   4. finalize recomputes from run_cells aggregation → counters = actual cell count, not 3
    //
    // The service-layer parts we can assert on:
    //   - resetForRerun zeros the counters before re-enqueueing
    //   - finalize uses aggregation SQL (not cumulative add), so it will reflect
    //     exactly what run_cells contains at the time it runs

    it('resetForRerun zeros counters before the worker fires', async () => {
      runsRepo.update.mockResolvedValue({ affected: 1 });
      // Simulated state after a full completed run
      await service.resetForRerun('run-1');
      expect(runsRepo.update).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ completedCells: 0, failedCells: 0 }),
      );
    });

    it('finalize SQL reads from run_cells, not from stale incremental counters', async () => {
      runsRepo.query.mockResolvedValue([]);
      await service.finalize('run-1');
      const [sql] = runsRepo.query.mock.calls[0] as [string, unknown[]];
      // Must aggregate from run_cells — this is the guard against counter drift
      expect(sql).toMatch(/FROM\s*\(/);
      expect(sql).toContain('run_cells');
      expect(sql).toContain('COUNT(*)');
    });
  });
});
