import { QUEUE_WAIT_MS } from '../workers/queue-wait.js';
import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import {
  EvalOutputEnforcementENUM,
  EvalOutputFormatENUM,
  EvalProviderENUM,
  EvalRunKindENUM,
  EvalRunStatusENUM,
  EvalTypeENUM,
} from '@redbricksoftware/eval-svc-sdk/types';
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
  description: null,
  systemPrompt: 'sp',
  userPrompt: 'up',
  inputData: 'id',
  evalType: EvalTypeENUM.JSON_EXACT,
  outputFormat: EvalOutputFormatENUM.JSON,
  outputSchema: null,
  outputSample: null,
  outputEnforcement: EvalOutputEnforcementENUM.NONE,
  judgeModelProvider: null,
  judgeModelId: null,
  scheduleEnabled: false,
  scheduleCron: null,
  nextScheduledRunAt: null,
  webhookEnabled: false,
  hasWebhookToken: false,
  expectedJson: { a: 1 },
  expectedText: null,
  evalPrompt: null,
  models: [
    { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
    { provider: EvalProviderENUM.OPENAI, modelId: 'gpt-4' },
  ],
  fieldOverrides: null,
  tags: [],
  attachments: [],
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
  let settingsService: { getDTO: jest.Mock };
  let costGuard: jest.Mocked<
    Pick<DryRunCostGuard, 'assertEstimateUnderCeiling'>
  >;
  // Exposed at describe scope so the batched-cell-save tests (runsservice-1-3)
  // can assert on em.save call shapes inside the create transaction.
  let mockManager: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
  };

  beforeEach(() => {
    mockManager = {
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
    settingsService = {
      getDTO: jest.fn().mockResolvedValue({
        judgeModelProvider: EvalProviderENUM.OPENAI,
        judgeModelId: 'judge-model',
      }),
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
      settingsService as never,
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

    it('counts the judge with each model (eval-svc-002-02)', async () => {
      testCasesService.findById.mockResolvedValue({
        ...makeTestCase(),
        evalType: EvalTypeENUM.JSON_REQUIRED_CLOSE,
        evalPrompt: 'Names may differ in case.',
      });
      await service.createForTestCase('tc-1', 'user-1');
      expect(costGuard.assertEstimateUnderCeiling).toHaveBeenCalledTimes(2);
      expect(costGuard.assertEstimateUnderCeiling).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: 'gpt-4' }),
        expect.objectContaining({ modelId: 'judge-model' }),
      );
    });

    it('keeps the judge that was priced with the run (eval-svc-002-02)', async () => {
      testCasesService.findById.mockResolvedValue({
        ...makeTestCase(),
        evalType: EvalTypeENUM.RUBRIC,
        evalPrompt: 'Is polite.',
      });
      await service.createForTestCase('tc-1', 'user-1');
      expect(settingsService.getDTO).toHaveBeenCalledTimes(1);
      expect(mockManager.save).toHaveBeenCalledWith(
        expect.objectContaining({
          testCaseSnapshot: expect.objectContaining({
            judge: {
              provider: EvalProviderENUM.OPENAI,
              modelId: 'judge-model',
            },
          }) as unknown,
        }),
      );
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

    it('accepts a committed run although the queue fails, for the sweep to enqueue (eval-svc-007-02)', async () => {
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation();
      queueService.enqueueCell.mockRejectedValueOnce(new Error('redis'));
      const { runId } = await service.createForTestCase('tc-1', 'user-1');
      expect(runId).toBeTruthy();
      // The other cell is not held up.
      expect(queueService.enqueueCell).toHaveBeenCalledTimes(2);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      errorSpy.mockRestore();
    });

    it('answers although the queue does not (eval-svc-007-02)', async () => {
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation();
      jest.useFakeTimers();
      // BullMQ waits for Redis to come back.
      queueService.enqueueCell.mockReturnValue(new Promise(() => undefined));
      const created = service.createForTestCase('tc-1', 'user-1');
      await jest.advanceTimersByTimeAsync(QUEUE_WAIT_MS);
      expect((await created).runId).toBeTruthy();
      expect(queueService.enqueueCell).toHaveBeenCalledTimes(2);
      expect(errorSpy).toHaveBeenCalledTimes(2);
      jest.useRealTimers();
      errorSpy.mockRestore();
    });

    // runsservice-1-3: cells persist in a SINGLE batched em.save(cells[]) rather
    // than one round-trip per model. em.save is called for the run (single
    // entity) and once for the whole cells array — never once per cell.
    it('persists all run cells in a SINGLE batched save (not one save per cell)', async () => {
      await service.createForTestCase('tc-1', 'user-1');

      const arraySaves = mockManager.save.mock.calls.filter(([arg]) =>
        Array.isArray(arg),
      );
      // Exactly one array-valued save — the batched cells.
      expect(arraySaves).toHaveLength(1);
      const [cells] = arraySaves[0] as [
        Array<{ runId: string; provider: string; modelId: string }>,
      ];
      // makeTestCase() has 2 models → 2 cells in the single batch.
      expect(cells).toHaveLength(2);

      // No individual RunCellEntity saved outside the batch — the only
      // non-array save is the run row itself.
      const nonArraySaves = mockManager.save.mock.calls.filter(
        ([arg]) => !Array.isArray(arg),
      );
      expect(nonArraySaves).toHaveLength(1);
    });

    it('batched cells carry the correct provider/modelId/runId fields (order preserved)', async () => {
      const result = await service.createForTestCase('tc-1', 'user-1');

      const arraySave = mockManager.save.mock.calls.find(([arg]) =>
        Array.isArray(arg),
      ) as [
        Array<{
          runId: string;
          provider: string;
          modelId: string;
          status: string;
        }>,
      ];
      const [cells] = arraySave;
      expect(
        cells.map((c) => ({ provider: c.provider, modelId: c.modelId })),
      ).toEqual([
        { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
        { provider: EvalProviderENUM.OPENAI, modelId: 'gpt-4' },
      ]);
      // Every cell is bound to the created run.
      expect(cells.every((c) => c.runId === result.runId)).toBe(true);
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

  describe('getLatestForTestCase (singular)', () => {
    it('returns the mapped RunDTO for the most recent run', async () => {
      runsRepo.findOne.mockResolvedValue(makeRunEntity({ id: 'run-latest' }));

      const result = await service.getLatestForTestCase('tc-1');

      expect(runsRepo.findOne).toHaveBeenCalledWith({
        where: { testCaseId: 'tc-1' },
        order: { createdAt: 'DESC' },
      });
      expect(result?.id).toBe('run-latest');
    });

    it('returns null when the test case has no runs', async () => {
      runsRepo.findOne.mockResolvedValue(null);

      const result = await service.getLatestForTestCase('tc-1');

      expect(result).toBeNull();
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

  describe('listForTestCase keyset pagination + cursor validation (runsservice-1-2 / L3)', () => {
    function makeListQb(rows: unknown[]) {
      return {
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        take: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(rows),
      };
    }

    // runsservice-1-2: the keyset must be TOTAL — (createdAt DESC, id DESC) —
    // so two runs sharing a millisecond createdAt have a deterministic,
    // gap-free order.
    it('orders by (createdAt DESC, id DESC) for a total keyset', async () => {
      const qb = makeListQb([]);
      runsRepo.createQueryBuilder.mockReturnValue(qb);

      await service.listForTestCase('tc-1', {});

      expect(qb.orderBy).toHaveBeenCalledWith('r."createdAt"', 'DESC');
      expect(qb.addOrderBy).toHaveBeenCalledWith('r."id"', 'DESC');
    });

    // Round-trip: a page's nextCursor encodes BOTH createdAt + id, and feeding
    // it back drives a tuple keyset predicate (strict createdAt OR equal-
    // createdAt-with-smaller-id). Format-agnostic — we never decode the cursor
    // by hand, only feed the server's own token back.
    it('round-trips the cursor: nextCursor encodes createdAt+id and drives a tuple keyset on the next page', async () => {
      const rowA = makeRunEntity({
        id: uuidv7(),
        createdAt: new Date('2026-05-22T10:00:00.123Z'),
      });
      const rowB = makeRunEntity({
        id: uuidv7(),
        createdAt: new Date('2026-05-22T09:00:00.000Z'),
      });
      // limit=1 → take(2); returning 2 rows makes hasMore true so a nextCursor
      // is minted from the last kept row (rowA).
      const qb1 = makeListQb([rowA, rowB]);
      runsRepo.createQueryBuilder.mockReturnValueOnce(qb1);

      const page1 = await service.listForTestCase('tc-1', { limit: 1 });
      expect(page1.items).toHaveLength(1);
      expect(page1.nextCursor).toBeTruthy();

      const qb2 = makeListQb([]);
      runsRepo.createQueryBuilder.mockReturnValueOnce(qb2);

      await service.listForTestCase('tc-1', {
        limit: 1,
        cursor: page1.nextCursor as string,
      });

      // The tuple keyset predicate carries BOTH the createdAt and the id of the
      // boundary row.
      expect(qb2.andWhere).toHaveBeenCalledTimes(1);
      const [clause, params] = qb2.andWhere.mock.calls[0] as [
        string,
        { cursorCreatedAt: string; cursorId: string },
      ];
      // strict-createdAt branch + equal-createdAt/smaller-id tiebreaker branch.
      expect(clause).toContain('r."createdAt" < :cursorCreatedAt');
      expect(clause).toContain('r."createdAt" = :cursorCreatedAt');
      expect(clause).toContain('r."id" < :cursorId');
      expect(params).toEqual({
        cursorCreatedAt: rowA.createdAt.toISOString(),
        cursorId: rowA.id,
      });
    });

    it('returns nextCursor=null when there is no next page', async () => {
      // One row for limit=1 → hasMore false → no cursor.
      const qb = makeListQb([
        makeRunEntity({ id: uuidv7(), createdAt: new Date('2026-05-22') }),
      ]);
      runsRepo.createQueryBuilder.mockReturnValue(qb);
      const page = await service.listForTestCase('tc-1', { limit: 1 });
      expect(page.nextCursor).toBeNull();
    });

    it('rejects a non-base64 cursor with BadRequestException', async () => {
      runsRepo.createQueryBuilder.mockReturnValue(makeListQb([]));
      await expect(
        service.listForTestCase('tc-1', { cursor: '!!!not base64!!!' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects base64 of a non-JSON payload with BadRequestException', async () => {
      runsRepo.createQueryBuilder.mockReturnValue(makeListQb([]));
      const cursor = Buffer.from('hello world').toString('base64');
      await expect(
        service.listForTestCase('tc-1', { cursor }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a cursor whose createdAt is not a parseable date', async () => {
      runsRepo.createQueryBuilder.mockReturnValue(makeListQb([]));
      const cursor = Buffer.from(
        JSON.stringify({ c: 'not-a-date', i: uuidv7() }),
      ).toString('base64');
      await expect(
        service.listForTestCase('tc-1', { cursor }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a cursor whose id is not a UUID (would 22P02 the uuid param)', async () => {
      runsRepo.createQueryBuilder.mockReturnValue(makeListQb([]));
      const cursor = Buffer.from(
        JSON.stringify({ c: '2026-05-22T10:00:00.000Z', i: 'not-a-uuid' }),
      ).toString('base64');
      await expect(
        service.listForTestCase('tc-1', { cursor }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a cursor missing the id field', async () => {
      runsRepo.createQueryBuilder.mockReturnValue(makeListQb([]));
      const cursor = Buffer.from(
        JSON.stringify({ c: '2026-05-22T10:00:00.000Z' }),
      ).toString('base64');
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

    it('binds only the run id ($1) and inlines the FAILED/COMPLETED enum literals', async () => {
      runsRepo.query.mockResolvedValue([]);
      await service.finalize('run-1');
      const [sql, params] = runsRepo.query.mock.calls[0] as [string, string[]];
      // finalize now delegates to finalizeRuns — the shared source of truth
      // shared with the reconciler — which inlines the fixed enum literals so a
      // single query string serves both the single-run and all-RUNNING scopes.
      expect(params).toEqual(['run-1']); // $1 = id, no $2/$3 status params
      expect(sql).toContain(
        `'${EvalRunStatusENUM.FAILED}'::eval_run_status_enum`,
      );
      expect(sql).toContain(
        `'${EvalRunStatusENUM.COMPLETED}'::eval_run_status_enum`,
      );
      // BUG-005 CASE: FAILED only when every terminal cell ERRORED.
      expect(sql).toMatch(
        /agg\."erroredCells" > 0 AND agg\."erroredCells" = r\."totalCells"/,
      );
    });

    it('recomputes totalCostUsd from the run_cells SUM (startuprecon-1-2 ground truth)', async () => {
      runsRepo.query.mockResolvedValue([]);
      await service.finalize('run-1');
      const [sql] = runsRepo.query.mock.calls[0] as [string];
      // A rerun-inflated cumulative cost must be discarded and recomputed.
      expect(sql).toContain('COALESCE(SUM("costUsd"), 0)');
      expect(sql).toContain('"totalCostUsd"   = agg."totalCostUsd"');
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

  describe('finalizeRuns (shared source of truth)', () => {
    it('all-RUNNING scope: no bound params, gates on r.status=RUNNING, returns the finalized ids', async () => {
      runsRepo.query.mockResolvedValue([{ id: 'run-a' }, { id: 'run-b' }]);
      const ids = await service.finalizeRuns({ allRunning: true });
      expect(ids).toEqual(['run-a', 'run-b']); // maps RETURNING r.id rows
      const [sql, params] = runsRepo.query.mock.calls[0] as [string, unknown[]];
      expect(params).toEqual([]); // no id param in the sweep
      expect(sql).toContain(
        `r.status = '${EvalRunStatusENUM.RUNNING}'::eval_run_status_enum`,
      );
      expect(sql).toContain('RETURNING r.id');
      // The all-runs sweep aggregates every run (no per-run WHERE in the agg).
      expect(sql).not.toContain('WHERE "runId" = $1');
    });

    it('single-run scope: binds [runId], scopes the aggregate to that run, runs on the passed manager (caller txn)', async () => {
      const managerQuery = jest.fn().mockResolvedValue([{ id: 'run-x' }]);
      const manager = { query: managerQuery } as unknown as EntityManager;

      const ids = await service.finalizeRuns({ runId: 'run-x' }, manager);

      expect(ids).toEqual(['run-x']);
      // Ran against the caller's transaction manager, NOT the default repo.
      expect(managerQuery).toHaveBeenCalledTimes(1);
      expect(runsRepo.query).not.toHaveBeenCalled();
      const [sql, params] = managerQuery.mock.calls[0] as [string, unknown[]];
      expect(params).toEqual(['run-x']);
      expect(sql).toContain('WHERE "runId" = $1');
      expect(sql).toContain('r.id = $1');
    });

    // RES-EVAL-3: the periodic sweep passes olderThanMs so it can never race a
    // finalize job still plausibly in flight for a run whose last cell JUST
    // completed. The single-run scope and the plain all-RUNNING sweep (no
    // olderThanMs) must NOT gain this predicate — only StartupReconciler's
    // fresh-per-boot invariant makes an ungated all-RUNNING sweep safe, and
    // finalize()'s single-run path is never age-gated.
    it('all-RUNNING scope with olderThanMs: binds it as the last param and gates on lastCellCompletedAt', async () => {
      runsRepo.query.mockResolvedValue([{ id: 'run-a' }]);

      const ids = await service.finalizeRuns({
        allRunning: true,
        olderThanMs: 120_000,
      });

      expect(ids).toEqual(['run-a']);
      const [sql, params] = runsRepo.query.mock.calls[0] as [string, unknown[]];
      expect(params).toEqual([120_000]);
      expect(sql).toContain(
        `r.status = '${EvalRunStatusENUM.RUNNING}'::eval_run_status_enum`,
      );
      expect(sql).toContain('agg."lastCellCompletedAt" < NOW()');
      expect(sql).toContain("$1::bigint * INTERVAL '1 millisecond'");
      // The aggregate itself always computes lastCellCompletedAt (MAX), whether
      // or not a caller filters on it — this scope just adds the WHERE clause.
      expect(sql).toContain('MAX("completedAt")');
    });

    it('all-RUNNING scope WITHOUT olderThanMs omits the age predicate (StartupReconciler behavior unchanged)', async () => {
      runsRepo.query.mockResolvedValue([{ id: 'run-a' }]);

      await service.finalizeRuns({ allRunning: true });

      const [sql, params] = runsRepo.query.mock.calls[0] as [string, unknown[]];
      expect(params).toEqual([]);
      expect(sql).not.toContain('lastCellCompletedAt" <');
    });

    it('single-run scope ignores olderThanMs even if present on the scope type (finalize() never age-gates)', async () => {
      const managerQuery = jest.fn().mockResolvedValue([{ id: 'run-x' }]);
      const manager = { query: managerQuery } as unknown as EntityManager;

      await service.finalizeRuns({ runId: 'run-x' }, manager);

      const [sql, params] = managerQuery.mock.calls[0] as [string, unknown[]];
      expect(params).toEqual(['run-x']);
      expect(sql).not.toContain('lastCellCompletedAt" <');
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

    it('writes in the transaction of the caller (eval-svc-006-01)', async () => {
      const update = jest.fn();
      await service.resetForRerun('run-1', {
        getRepository: () => ({ update }),
      } as never);
      expect(update).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ status: EvalRunStatusENUM.RUNNING }),
      );
      expect(runsRepo.update).not.toHaveBeenCalled();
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
