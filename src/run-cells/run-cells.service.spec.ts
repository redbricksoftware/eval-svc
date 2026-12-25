import { QUEUE_WAIT_MS } from '../workers/queue-wait.js';
import {
  ConflictException,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { RunCellsService } from './run-cells.service.js';
import { DryRunCostGuardError } from '../costCalculator/dry-run-cost-guard.js';

function makeCell(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cell-1',
    runId: 'run-1',
    provider: EvalProviderENUM.ANTHROPIC,
    modelId: 'claude-3',
    status: EvalRunCellStatusENUM.PENDING,
    capturedOutput: null,
    capturedJson: null,
    judgeVerdict: null,
    diffSummary: null,
    tokensIn: 0,
    tokensOut: 0,
    latencyMs: 0,
    costUsd: null,
    errorCode: null,
    errorMessage: null,
    attempt: 0,
    createdAt: new Date('2026-05-22'),
    completedAt: null,
    ...overrides,
  };
}

// A frozen run.testCaseSnapshot the add-cell/rerun paths validate against
// (runcellsserv-1-3 / 1-5). Mirrors the shape RunsService.createForTestCase
// stores (the full test case): models + prompts.
function snapshot(
  models: Array<{ provider: EvalProviderENUM; modelId: string }>,
) {
  return {
    systemPrompt: 'sys',
    userPrompt: 'user',
    inputData: 'input',
    models,
  };
}

function makeRun(overrides: Record<string, unknown> = {}) {
  return {
    id: 'run-1',
    testCaseId: 'tc-1',
    testCaseSnapshot: snapshot([
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
    ]),
    ...overrides,
  };
}

describe('RunCellsService', () => {
  let service: RunCellsService;
  let cellsRepo: {
    findOne: jest.Mock;
    find: jest.Mock;
    query: jest.Mock;
    save: jest.Mock;
    create: jest.Mock;
    manager: { transaction: jest.Mock };
  };
  let queueService: {
    enqueueCell: jest.Mock;
    removeFinalizeJob: jest.Mock;
    requeueCell: jest.Mock;
  };
  let runsService: {
    getById: jest.Mock;
    resetForRerun: jest.Mock;
  };
  let settingsService: { getDTO: jest.Mock };
  let costGuard: { assertEstimateUnderCeiling: jest.Mock };

  beforeEach(() => {
    cellsRepo = {
      findOne: jest.fn(),
      find: jest.fn(),
      query: jest.fn(),
      save: jest.fn(),
      create: jest.fn((data: unknown) => data),
      manager: {
        transaction: jest.fn((fn: (em: unknown) => unknown) =>
          fn({ query: cellsRepo.query }),
        ),
      },
    };
    queueService = {
      enqueueCell: jest.fn().mockResolvedValue(undefined),
      removeFinalizeJob: jest.fn().mockResolvedValue(undefined),
      requeueCell: jest.fn().mockResolvedValue(false),
    };
    runsService = {
      // Default: a run whose snapshot carries the makeCell default model, so the
      // rerun cost-ceiling pre-flight has a snapshot to estimate against.
      getById: jest.fn().mockResolvedValue(makeRun()),
      resetForRerun: jest.fn().mockResolvedValue(undefined),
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

    // Constructor order (runcellsserv-1-3 dropped the TestCasesService dep):
    // cells, queueService, runsService, costGuard.
    service = new RunCellsService(
      cellsRepo as never,
      queueService as never,
      runsService as never,
      costGuard as never,
      settingsService as never,
    );
  });

  describe('addCellAndRun', () => {
    it('inserts a PENDING cell, bumps totalCells, resets counters, and enqueues in correct order', async () => {
      runsService.getById.mockResolvedValue(
        makeRun({
          testCaseSnapshot: snapshot([
            { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
            { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
          ]),
        }),
      );
      // app-level pre-check: no existing cell
      cellsRepo.findOne.mockResolvedValueOnce(null);

      const emSave = jest
        .fn()
        .mockImplementation((_: unknown, data: unknown) =>
          Promise.resolve(data),
        );
      const emQuery = jest.fn().mockResolvedValue(undefined);
      const emUpdate = jest.fn().mockResolvedValue(undefined);
      cellsRepo.manager.transaction = jest
        .fn()
        .mockImplementation((fn: (em: unknown) => unknown) =>
          fn({ save: emSave, query: emQuery, update: emUpdate }),
        );

      // post-txn findOne to hydrate the DTO
      cellsRepo.findOne.mockResolvedValueOnce(
        makeCell({
          provider: EvalProviderENUM.OLLAMA,
          modelId: 'qwen3.6:latest',
        }),
      );

      const result = await service.addCellAndRun(
        'run-1',
        EvalProviderENUM.OLLAMA,
        'qwen3.6:latest',
      );

      // EntityManager save called with the right shape
      expect(emSave).toHaveBeenCalledWith(
        expect.anything(), // RunCellEntity constructor ref
        expect.objectContaining({
          runId: 'run-1',
          provider: EvalProviderENUM.OLLAMA,
          modelId: 'qwen3.6:latest',
          status: EvalRunCellStatusENUM.PENDING,
        }),
      );
      // EntityManager query called to bump totalCells
      expect(emQuery).toHaveBeenCalledWith(
        expect.stringContaining('"totalCells"'),
        expect.arrayContaining([1, 'run-1']),
      );
      // EntityManager update called to reset the run counters
      expect(emUpdate).toHaveBeenCalled();

      // enqueueCell fires AFTER the transaction with attempt=0 for new cells (H1 fix)
      expect(queueService.enqueueCell).toHaveBeenCalledWith(
        expect.objectContaining({ runId: 'run-1', attempt: 0 }),
        EvalProviderENUM.OLLAMA,
      );
      expect(result.provider).toBe(EvalProviderENUM.OLLAMA);

      // EVALSVC-BUG-001: removeFinalizeJob must fire for the same reason
      // resetForRerun calls it (runs.service.ts) — this transaction just
      // flipped the run back to RUNNING, so the retained completed
      // finalize-<runId> job must be cleared before the new cell's own
      // finalize can land.
      expect(queueService.removeFinalizeJob).toHaveBeenCalledWith('run-1');

      // Call ORDER: save → query → update, then removeFinalizeJob/enqueueCell
      // after the transaction commits.
      expect(emSave.mock.invocationCallOrder[0]).toBeLessThan(
        emQuery.mock.invocationCallOrder[0],
      );
      expect(emQuery.mock.invocationCallOrder[0]).toBeLessThan(
        emUpdate.mock.invocationCallOrder[0],
      );
      expect(emUpdate.mock.invocationCallOrder[0]).toBeLessThan(
        queueService.removeFinalizeJob.mock.invocationCallOrder[0],
      );
      expect(
        queueService.removeFinalizeJob.mock.invocationCallOrder[0],
      ).toBeLessThan(queueService.enqueueCell.mock.invocationCallOrder[0]);
    });

    it('removes the retained completed finalize job so a cell added to a just-completed run can re-finalize (EVALSVC-BUG-001)', async () => {
      runsService.getById.mockResolvedValue(
        makeRun({
          testCaseSnapshot: snapshot([
            { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
          ]),
        }),
      );
      cellsRepo.findOne.mockResolvedValueOnce(null); // no existing cell

      const emSave = jest
        .fn()
        .mockImplementation((_: unknown, data: unknown) =>
          Promise.resolve(data),
        );
      cellsRepo.manager.transaction = jest
        .fn()
        .mockImplementation((fn: (em: unknown) => unknown) =>
          fn({
            save: emSave,
            query: jest.fn().mockResolvedValue(undefined),
            update: jest.fn().mockResolvedValue(undefined),
          }),
        );
      cellsRepo.findOne.mockResolvedValueOnce(makeCell());

      await service.addCellAndRun(
        'run-1',
        EvalProviderENUM.ANTHROPIC,
        'claude-3',
      );

      expect(queueService.removeFinalizeJob).toHaveBeenCalledTimes(1);
      expect(queueService.removeFinalizeJob).toHaveBeenCalledWith('run-1');
      expect(queueService.enqueueCell).toHaveBeenCalledWith(
        expect.objectContaining({ runId: 'run-1', attempt: 0 }),
        EvalProviderENUM.ANTHROPIC,
      );
    });

    it('validates membership against the FROZEN snapshot, not the live test case (runcellsserv-1-3)', async () => {
      // The snapshot still carries a Gemini model even if the live test case
      // has since dropped it. The add must succeed off the snapshot alone —
      // there is no live-test-case lookup anymore.
      runsService.getById.mockResolvedValue(
        makeRun({
          testCaseSnapshot: snapshot([
            { provider: EvalProviderENUM.GEMINI, modelId: 'gemini-2.0-flash' },
          ]),
        }),
      );
      cellsRepo.findOne.mockResolvedValueOnce(null);
      cellsRepo.manager.transaction = jest
        .fn()
        .mockImplementation((fn: (em: unknown) => unknown) =>
          fn({
            save: jest.fn().mockResolvedValue(undefined),
            query: jest.fn().mockResolvedValue(undefined),
            update: jest.fn().mockResolvedValue(undefined),
          }),
        );
      cellsRepo.findOne.mockResolvedValueOnce(
        makeCell({
          provider: EvalProviderENUM.GEMINI,
          modelId: 'gemini-2.0-flash',
        }),
      );

      await expect(
        service.addCellAndRun(
          'run-1',
          EvalProviderENUM.GEMINI,
          'gemini-2.0-flash',
        ),
      ).resolves.toBeDefined();
      expect(queueService.enqueueCell).toHaveBeenCalled();
    });

    it('throws BadRequestException when the run snapshot is missing/malformed (runcellsserv-1-3)', async () => {
      runsService.getById.mockResolvedValue(
        makeRun({ testCaseSnapshot: null }),
      );

      await expect(
        service.addCellAndRun('run-1', EvalProviderENUM.ANTHROPIC, 'claude-3'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(cellsRepo.manager.transaction).not.toHaveBeenCalled();
    });

    it('throws ConflictException when a cell already exists for (provider, modelId)', async () => {
      runsService.getById.mockResolvedValue(
        makeRun({
          testCaseSnapshot: snapshot([
            { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
          ]),
        }),
      );
      cellsRepo.findOne.mockResolvedValueOnce(
        makeCell({
          provider: EvalProviderENUM.OLLAMA,
          modelId: 'qwen3.6:latest',
        }),
      );

      await expect(
        service.addCellAndRun(
          'run-1',
          EvalProviderENUM.OLLAMA,
          'qwen3.6:latest',
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(cellsRepo.manager.transaction).not.toHaveBeenCalled();
      expect(queueService.enqueueCell).not.toHaveBeenCalled();
      expect(queueService.removeFinalizeJob).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when (provider, modelId) is not in the snapshot models', async () => {
      runsService.getById.mockResolvedValue(
        makeRun({
          testCaseSnapshot: snapshot([
            { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
          ]),
        }),
      );

      await expect(
        service.addCellAndRun(
          'run-1',
          EvalProviderENUM.OLLAMA,
          'qwen3.6:latest',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(cellsRepo.manager.transaction).not.toHaveBeenCalled();
    });

    it('allows adding a model present in live test_cases.models even when absent from frozen snapshot.models', async () => {
      const testCasesRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'tc-1',
          models: [
            { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
            { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
          ],
        }),
      };
      const serviceWithTestCases = new RunCellsService(
        cellsRepo as never,
        queueService as never,
        runsService as never,
        costGuard as never,
        settingsService as never,
        testCasesRepo as never,
      );

      runsService.getById.mockResolvedValue(
        makeRun({
          testCaseId: 'tc-1',
          testCaseSnapshot: snapshot([
            { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
          ]),
        }),
      );
      cellsRepo.findOne.mockResolvedValueOnce(null);
      cellsRepo.manager.transaction = jest
        .fn()
        .mockImplementation((fn: (em: unknown) => unknown) =>
          fn({
            save: jest.fn().mockResolvedValue(undefined),
            query: jest.fn().mockResolvedValue(undefined),
            update: jest.fn().mockResolvedValue(undefined),
          }),
        );
      cellsRepo.findOne.mockResolvedValueOnce(
        makeCell({
          provider: EvalProviderENUM.OLLAMA,
          modelId: 'qwen3.6:latest',
        }),
      );

      const res = await serviceWithTestCases.addCellAndRun(
        'run-1',
        EvalProviderENUM.OLLAMA,
        'qwen3.6:latest',
      );
      expect(testCasesRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'tc-1' },
      });
      expect(res.provider).toBe(EvalProviderENUM.OLLAMA);
      expect(res.modelId).toBe('qwen3.6:latest');
      expect(queueService.enqueueCell).toHaveBeenCalled();
    });

    it('throws BadRequestException when model is in neither snapshot.models nor live test_cases.models', async () => {
      const testCasesRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'tc-1',
          models: [
            { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
          ],
        }),
      };
      const serviceWithTestCases = new RunCellsService(
        cellsRepo as never,
        queueService as never,
        runsService as never,
        costGuard as never,
        settingsService as never,
        testCasesRepo as never,
      );

      runsService.getById.mockResolvedValue(
        makeRun({
          testCaseId: 'tc-1',
          testCaseSnapshot: snapshot([
            { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
          ]),
        }),
      );

      await expect(
        serviceWithTestCases.addCellAndRun(
          'run-1',
          EvalProviderENUM.OLLAMA,
          'qwen3.6:latest',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(testCasesRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'tc-1' },
      });
      expect(cellsRepo.manager.transaction).not.toHaveBeenCalled();
    });

    it('still allows snapshot models and rejects non-snapshot models cleanly when live test case is deleted', async () => {
      const testCasesRepo = {
        findOne: jest.fn().mockResolvedValue(null),
      };
      const serviceWithTestCases = new RunCellsService(
        cellsRepo as never,
        queueService as never,
        runsService as never,
        costGuard as never,
        settingsService as never,
        testCasesRepo as never,
      );

      runsService.getById.mockResolvedValue(
        makeRun({
          testCaseId: 'tc-deleted',
          testCaseSnapshot: snapshot([
            { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
          ]),
        }),
      );
      cellsRepo.findOne.mockResolvedValueOnce(null);
      cellsRepo.manager.transaction = jest
        .fn()
        .mockImplementation((fn: (em: unknown) => unknown) =>
          fn({
            save: jest.fn().mockResolvedValue(undefined),
            query: jest.fn().mockResolvedValue(undefined),
            update: jest.fn().mockResolvedValue(undefined),
          }),
        );
      cellsRepo.findOne.mockResolvedValueOnce(makeCell());

      // Snapshot model succeeds without needing live test case
      await expect(
        serviceWithTestCases.addCellAndRun(
          'run-1',
          EvalProviderENUM.ANTHROPIC,
          'claude-3',
        ),
      ).resolves.toBeDefined();
      expect(testCasesRepo.findOne).not.toHaveBeenCalled();

      // Absent model cleanly 400s when live test case is null
      await expect(
        serviceWithTestCases.addCellAndRun(
          'run-1',
          EvalProviderENUM.OLLAMA,
          'qwen3.6:latest',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(testCasesRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'tc-deleted' },
      });
    });

    it('prices added live-test-case model against frozen snapshot prompts rather than live prompts', async () => {
      const testCasesRepo = {
        findOne: jest.fn().mockResolvedValue({
          id: 'tc-1',
          systemPrompt: 'LIVE MUTATED SYSTEM PROMPT',
          userPrompt: 'LIVE MUTATED USER PROMPT',
          inputData: 'LIVE MUTATED INPUT',
          models: [
            { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
          ],
        }),
      };
      const serviceWithTestCases = new RunCellsService(
        cellsRepo as never,
        queueService as never,
        runsService as never,
        costGuard as never,
        settingsService as never,
        testCasesRepo as never,
      );

      runsService.getById.mockResolvedValue(
        makeRun({
          testCaseId: 'tc-1',
          testCaseSnapshot: {
            systemPrompt: 'FROZEN SYS',
            userPrompt: 'FROZEN USR',
            inputData: 'FROZEN IN',
            models: [],
          },
        }),
      );
      cellsRepo.findOne.mockResolvedValueOnce(null);
      cellsRepo.manager.transaction = jest
        .fn()
        .mockImplementation((fn: (em: unknown) => unknown) =>
          fn({
            save: jest.fn().mockResolvedValue(undefined),
            query: jest.fn().mockResolvedValue(undefined),
            update: jest.fn().mockResolvedValue(undefined),
          }),
        );
      cellsRepo.findOne.mockResolvedValueOnce(
        makeCell({
          provider: EvalProviderENUM.OLLAMA,
          modelId: 'qwen3.6:latest',
        }),
      );

      await serviceWithTestCases.addCellAndRun(
        'run-1',
        EvalProviderENUM.OLLAMA,
        'qwen3.6:latest',
      );
      expect(costGuard.assertEstimateUnderCeiling).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: EvalProviderENUM.OLLAMA,
          modelId: 'qwen3.6:latest',
          promptChars:
            'FROZEN SYS'.length + 'FROZEN USR'.length + 'FROZEN IN'.length,
        }),
      );
    });

    it('throws NotFoundException when run does not exist', async () => {
      runsService.getById.mockRejectedValue(
        new NotFoundException('run not found'),
      );
      await expect(
        service.addCellAndRun(
          'bad-run',
          EvalProviderENUM.OLLAMA,
          'qwen3.6:latest',
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses to add a cell when the estimate exceeds the hard ceiling', async () => {
      runsService.getById.mockResolvedValue(
        makeRun({
          testCaseSnapshot: snapshot([
            { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
          ]),
        }),
      );
      cellsRepo.findOne.mockResolvedValueOnce(null);
      costGuard.assertEstimateUnderCeiling.mockRejectedValue(
        new DryRunCostGuardError(99, 0.0001),
      );

      await expect(
        service.addCellAndRun('run-1', EvalProviderENUM.ANTHROPIC, 'claude-3'),
      ).rejects.toBeInstanceOf(DryRunCostGuardError);
      expect(cellsRepo.manager.transaction).not.toHaveBeenCalled();
      expect(queueService.enqueueCell).not.toHaveBeenCalled();
      expect(queueService.removeFinalizeJob).not.toHaveBeenCalled();
    });

    it('translates Postgres 23505 (unique_violation) to ConflictException', async () => {
      runsService.getById.mockResolvedValue(
        makeRun({
          testCaseSnapshot: snapshot([
            { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
          ]),
        }),
      );
      // app-level pre-check passes (null), but DB constraint fires inside txn
      cellsRepo.findOne.mockResolvedValueOnce(null);

      const dbError = Object.assign(
        new QueryFailedError('insert into run_cells', [], new Error('dup key')),
        { driverError: { code: '23505' } },
      );
      cellsRepo.manager.transaction = jest.fn().mockRejectedValue(dbError);

      await expect(
        service.addCellAndRun(
          'run-1',
          EvalProviderENUM.OLLAMA,
          'qwen3.6:latest',
        ),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(queueService.enqueueCell).not.toHaveBeenCalled();
      expect(queueService.removeFinalizeJob).not.toHaveBeenCalled();
    });

    it('throws NotFoundException (not a TypeError) when the post-create re-read is null (runcellsserv-1-6)', async () => {
      runsService.getById.mockResolvedValue(
        makeRun({
          testCaseSnapshot: snapshot([
            { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
          ]),
        }),
      );
      cellsRepo.findOne.mockResolvedValueOnce(null); // pre-check: no existing
      cellsRepo.manager.transaction = jest
        .fn()
        .mockImplementation((fn: (em: unknown) => unknown) =>
          fn({
            save: jest.fn().mockResolvedValue(undefined),
            query: jest.fn().mockResolvedValue(undefined),
            update: jest.fn().mockResolvedValue(undefined),
          }),
        );
      cellsRepo.findOne.mockResolvedValueOnce(null); // post-txn re-read vanished

      await expect(
        service.addCellAndRun(
          'run-1',
          EvalProviderENUM.OLLAMA,
          'qwen3.6:latest',
        ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('listForRun (runcellsserv-1-2)', () => {
    it('rejects an out-of-enum status filter with a clean BadRequestException', async () => {
      await expect(
        service.listForRun('run-1', {
          status: 'garbage' as EvalRunCellStatusENUM,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(cellsRepo.find).not.toHaveBeenCalled();
    });

    it('rejects an out-of-enum provider filter with a clean BadRequestException', async () => {
      await expect(
        service.listForRun('run-1', {
          provider: 'garbage' as EvalProviderENUM,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(cellsRepo.find).not.toHaveBeenCalled();
    });

    it('applies validated enum filters to the where clause', async () => {
      cellsRepo.find.mockResolvedValue([]);
      await service.listForRun('run-1', {
        status: EvalRunCellStatusENUM.PASSED,
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-3',
      });
      expect(cellsRepo.find).toHaveBeenCalledWith({
        where: {
          runId: 'run-1',
          status: EvalRunCellStatusENUM.PASSED,
          provider: EvalProviderENUM.ANTHROPIC,
          modelId: 'claude-3',
        },
        order: { createdAt: 'ASC' },
      });
    });
  });

  describe('runId-scoped lookup (L2)', () => {
    it('getById scopes the lookup to the supplied runId', async () => {
      cellsRepo.findOne.mockResolvedValue(makeCell());
      await service.getById('cell-1', 'run-1');
      expect(cellsRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'cell-1', runId: 'run-1' },
      });
    });

    it('getById 404s when the cell belongs to a different run', async () => {
      // Repo returns null because the (id, runId) pair doesn't match.
      cellsRepo.findOne.mockResolvedValue(null);
      await expect(
        service.getById('cell-1', 'other-run'),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(cellsRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'cell-1', runId: 'other-run' },
      });
    });

    it('rerun passes attempt+1 to enqueueCell so the rerun is not deduped by BullMQ (H1)', async () => {
      // Cell was previously completed (terminal) at attempt=0; rerun should
      // enqueue with attempt=1.
      const completedCell = makeCell({
        attempt: 0,
        status: EvalRunCellStatusENUM.PASSED,
      });
      cellsRepo.findOne
        .mockResolvedValueOnce(completedCell) // initial lookup
        .mockResolvedValueOnce(makeCell({ attempt: 1 })); // post-update fetch
      cellsRepo.query.mockResolvedValue([{ id: 'cell-1' }]);

      await service.rerun('cell-1', 'run-1');

      expect(queueService.enqueueCell).toHaveBeenCalledWith(
        expect.objectContaining({ cellId: 'cell-1', attempt: 1 }),
        EvalProviderENUM.ANTHROPIC,
      );
    });

    it('rerun scopes the lookup to the supplied runId and 404s on mismatch', async () => {
      cellsRepo.findOne.mockResolvedValue(null);
      await expect(service.rerun('cell-1', 'other-run')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(cellsRepo.findOne).toHaveBeenCalledWith({
        where: { id: 'cell-1', runId: 'other-run' },
      });
      // No state mutated when the scoped lookup misses.
      expect(cellsRepo.query).not.toHaveBeenCalled();
      expect(runsService.resetForRerun).not.toHaveBeenCalled();
      expect(queueService.enqueueCell).not.toHaveBeenCalled();
    });

    describe('EVALSVC-BUG-006 — rerun requires a terminal-status cell', () => {
      it.each([EvalRunCellStatusENUM.PENDING, EvalRunCellStatusENUM.RUNNING])(
        'rejects with ConflictException when the cell is %s (still pending/running)',
        async (status) => {
          cellsRepo.findOne.mockResolvedValue(makeCell({ status }));
          // The UPDATE ... WHERE status IN (terminal) affects zero rows.
          cellsRepo.query.mockResolvedValue([]);

          await expect(service.rerun('cell-1', 'run-1')).rejects.toBeInstanceOf(
            ConflictException,
          );

          // No side effects on a rejected rerun.
          expect(runsService.resetForRerun).not.toHaveBeenCalled();
          expect(queueService.enqueueCell).not.toHaveBeenCalled();
        },
      );

      it.each([
        EvalRunCellStatusENUM.PASSED,
        EvalRunCellStatusENUM.FAILED,
        EvalRunCellStatusENUM.ERRORED,
      ])('allows rerun when the cell is %s (terminal)', async (status) => {
        cellsRepo.findOne
          .mockResolvedValueOnce(makeCell({ status, attempt: 0 }))
          .mockResolvedValueOnce(makeCell({ attempt: 1 }));
        cellsRepo.query.mockResolvedValue([{ id: 'cell-1' }]);

        await expect(service.rerun('cell-1', 'run-1')).resolves.toBeDefined();

        expect(runsService.resetForRerun).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({ query: cellsRepo.query }),
        );
        expect(queueService.enqueueCell).toHaveBeenCalled();
      });

      it('treats a TypeORM UPDATE…RETURNING tuple result as the rows, not [rows,count] (returningRows)', async () => {
        // Against a REAL DB, query() returns `[rows, affectedCount]`. A matched
        // rerun therefore yields `[[{id}], 1]`; the guard must read the inner
        // rows array (length 1 → proceed), not the tuple (length 2).
        cellsRepo.findOne
          .mockResolvedValueOnce(
            makeCell({ status: EvalRunCellStatusENUM.PASSED, attempt: 0 }),
          )
          .mockResolvedValueOnce(makeCell({ attempt: 1 }));
        cellsRepo.query.mockResolvedValue([[{ id: 'cell-1' }], 1]);

        await expect(service.rerun('cell-1', 'run-1')).resolves.toBeDefined();
        expect(runsService.resetForRerun).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({ query: cellsRepo.query }),
        );
      });

      it('rejects with ConflictException on an empty tuple result (no terminal row matched)', async () => {
        cellsRepo.findOne.mockResolvedValue(
          makeCell({ status: EvalRunCellStatusENUM.RUNNING }),
        );
        // Real-DB shape for a zero-row UPDATE…RETURNING: `[[], 0]`.
        cellsRepo.query.mockResolvedValue([[], 0]);

        await expect(service.rerun('cell-1', 'run-1')).rejects.toBeInstanceOf(
          ConflictException,
        );
        expect(runsService.resetForRerun).not.toHaveBeenCalled();
        expect(queueService.enqueueCell).not.toHaveBeenCalled();
      });
    });

    describe('when the queue or the database fails (eval-svc-006-01)', () => {
      let errorSpy: jest.SpyInstance;
      beforeEach(() => {
        errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      });
      afterEach(() => errorSpy.mockRestore());

      it.each(['removeFinalizeJob', 'enqueueCell'] as const)(
        'accepts a committed rerun although %s fails, for the sweep to enqueue',
        async (method) => {
          queueService[method].mockRejectedValue(new Error('redis'));
          cellsRepo.findOne
            .mockResolvedValueOnce(
              makeCell({ status: EvalRunCellStatusENUM.PASSED }),
            )
            .mockResolvedValueOnce(makeCell({ attempt: 1 }));
          cellsRepo.query.mockResolvedValue([[{ id: 'cell-1' }], 1]);
          expect(await service.rerun('cell-1', 'run-1')).toMatchObject({
            status: EvalRunCellStatusENUM.PENDING,
            attempt: 1,
          });
          expect(errorSpy).toHaveBeenCalled();
        },
      );

      it('resets the cell and the run together or not at all', async () => {
        const committed = jest.fn();
        cellsRepo.manager.transaction.mockImplementation(
          async (fn: (em: unknown) => Promise<unknown>) => {
            const result = await fn({ query: cellsRepo.query });
            committed();
            return result;
          },
        );
        cellsRepo.findOne.mockResolvedValue(
          makeCell({ status: EvalRunCellStatusENUM.PASSED }),
        );
        cellsRepo.query.mockResolvedValue([[{ id: 'cell-1' }], 1]);
        runsService.resetForRerun.mockRejectedValue(new Error('timeout'));
        await expect(service.rerun('cell-1', 'run-1')).rejects.toThrow(
          'timeout',
        );
        expect(committed).not.toHaveBeenCalled();
        expect(queueService.enqueueCell).not.toHaveBeenCalled();
      });

      it('issues a PENDING cell again whose job is gone', async () => {
        cellsRepo.findOne.mockResolvedValue(makeCell({ attempt: 3 }));
        cellsRepo.query.mockResolvedValue([[], 0]);
        queueService.requeueCell.mockResolvedValue(true);
        expect(await service.rerun('cell-1', 'run-1')).toMatchObject({
          status: EvalRunCellStatusENUM.PENDING,
          attempt: 3,
        });
        expect(queueService.requeueCell).toHaveBeenCalledWith(
          { cellId: 'cell-1', runId: 'run-1', attempt: 3 },
          EvalProviderENUM.ANTHROPIC,
        );
      });

      describe('and the queue does not answer at all (eval-svc-007-02)', () => {
        beforeEach(() => jest.useFakeTimers());
        afterEach(() => jest.useRealTimers());
        const never = new Promise<never>(() => undefined);

        it('answers a rerun', async () => {
          queueService.removeFinalizeJob.mockReturnValue(never);
          cellsRepo.findOne
            .mockResolvedValueOnce(
              makeCell({ status: EvalRunCellStatusENUM.PASSED }),
            )
            .mockResolvedValueOnce(makeCell({ attempt: 1 }));
          cellsRepo.query.mockResolvedValue([[{ id: 'cell-1' }], 1]);
          const rerun = service.rerun('cell-1', 'run-1');
          await jest.advanceTimersByTimeAsync(QUEUE_WAIT_MS);
          await expect(rerun).resolves.toMatchObject({ attempt: 1 });
        });

        it('answers a rerun of a PENDING cell, which the sweep looks after', async () => {
          queueService.requeueCell.mockReturnValue(never);
          cellsRepo.findOne.mockResolvedValue(makeCell({ attempt: 3 }));
          cellsRepo.query.mockResolvedValue([[], 0]);
          const rerun = service.rerun('cell-1', 'run-1');
          await jest.advanceTimersByTimeAsync(QUEUE_WAIT_MS);
          await expect(rerun).resolves.toMatchObject({ attempt: 3 });
        });

        it('answers an added cell', async () => {
          queueService.enqueueCell.mockReturnValue(never);
          cellsRepo.findOne
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(makeCell());
          cellsRepo.manager.transaction.mockResolvedValue(undefined);
          const added = service.addCellAndRun(
            'run-1',
            EvalProviderENUM.ANTHROPIC,
            'claude-3',
          );
          await jest.advanceTimersByTimeAsync(QUEUE_WAIT_MS);
          await expect(added).resolves.toMatchObject({
            status: EvalRunCellStatusENUM.PENDING,
          });
        });
      });

      it('accepts an added cell although the queue fails', async () => {
        queueService.enqueueCell.mockRejectedValue(new Error('redis'));
        cellsRepo.findOne
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(makeCell());
        cellsRepo.manager.transaction.mockResolvedValue(undefined);
        await expect(
          service.addCellAndRun(
            'run-1',
            EvalProviderENUM.ANTHROPIC,
            'claude-3',
          ),
        ).resolves.toMatchObject({ status: EvalRunCellStatusENUM.PENDING });
      });
    });

    describe('runcellsserv-1-1 — rerun resets the prior attempt cost/usage', () => {
      it('nulls costUsd and zeroes tokensIn/tokensOut/latencyMs in the reset UPDATE', async () => {
        cellsRepo.findOne
          .mockResolvedValueOnce(
            makeCell({ status: EvalRunCellStatusENUM.PASSED, costUsd: 0.05 }),
          )
          .mockResolvedValueOnce(makeCell({ attempt: 1 }));
        cellsRepo.query.mockResolvedValue([{ id: 'cell-1' }]);

        await service.rerun('cell-1', 'run-1');

        const calls = cellsRepo.query.mock.calls as Array<[string, unknown[]]>;
        const sql = calls[0][0];
        expect(sql).toMatch(/"costUsd"\s*=\s*NULL/);
        expect(sql).toMatch(/"tokensIn"\s*=\s*0/);
        expect(sql).toMatch(/"tokensOut"\s*=\s*0/);
        expect(sql).toMatch(/"latencyMs"\s*=\s*0/);
      });
    });

    describe('runcellsserv-1-5 — rerun enforces the cost ceiling', () => {
      it('refuses a rerun whose estimate exceeds the ceiling, before any mutation', async () => {
        cellsRepo.findOne.mockResolvedValue(
          makeCell({ status: EvalRunCellStatusENUM.PASSED }),
        );
        costGuard.assertEstimateUnderCeiling.mockRejectedValue(
          new DryRunCostGuardError(99, 0.0001),
        );

        await expect(service.rerun('cell-1', 'run-1')).rejects.toBeInstanceOf(
          DryRunCostGuardError,
        );

        // Pre-flight: no row mutation, no counter reset, no enqueue.
        expect(cellsRepo.query).not.toHaveBeenCalled();
        expect(runsService.resetForRerun).not.toHaveBeenCalled();
        expect(queueService.enqueueCell).not.toHaveBeenCalled();
      });

      it('prices the judge of the run, not the one of the settings (eval-svc-002-02)', async () => {
        const judge = {
          provider: EvalProviderENUM.ANTHROPIC,
          modelId: 'judge-of-the-run',
        };
        const run = makeRun();
        runsService.getById.mockResolvedValue({
          ...run,
          testCaseSnapshot: {
            ...(run.testCaseSnapshot as object),
            evalType: EvalTypeENUM.RUBRIC,
            judge,
          },
        });
        cellsRepo.findOne
          .mockResolvedValueOnce(
            makeCell({ status: EvalRunCellStatusENUM.PASSED }),
          )
          .mockResolvedValueOnce(makeCell({ attempt: 1 }));
        cellsRepo.query.mockResolvedValue([[{ id: 'cell-1' }], 1]);
        await service.rerun('cell-1', 'run-1');
        expect(costGuard.assertEstimateUnderCeiling).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining(judge),
        );
        expect(settingsService.getDTO).not.toHaveBeenCalled();
      });

      it('estimates the ceiling against the run snapshot for the cell model', async () => {
        cellsRepo.findOne
          .mockResolvedValueOnce(
            makeCell({ status: EvalRunCellStatusENUM.PASSED }),
          )
          .mockResolvedValueOnce(makeCell({ attempt: 1 }));
        cellsRepo.query.mockResolvedValue([{ id: 'cell-1' }]);

        await service.rerun('cell-1', 'run-1');

        expect(runsService.getById).toHaveBeenCalledWith('run-1');
        expect(costGuard.assertEstimateUnderCeiling).toHaveBeenCalledWith(
          expect.objectContaining({
            provider: EvalProviderENUM.ANTHROPIC,
            modelId: 'claude-3',
          }),
        );
      });
    });

    it('counts the judge of the snapshot (eval-svc-002-02)', async () => {
      cellsRepo.findOne.mockResolvedValue(
        makeCell({ status: EvalRunCellStatusENUM.PASSED }),
      );
      cellsRepo.query.mockResolvedValue([[{ id: 'cell-1' }], 1]);
      runsService.getById.mockResolvedValue(
        makeRun({
          testCaseSnapshot: { ...snapshot([]), evalType: EvalTypeENUM.RUBRIC },
        }),
      );
      await service.rerun('cell-1', 'run-1');
      expect(costGuard.assertEstimateUnderCeiling).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: 'claude-3' }),
        expect.objectContaining({ modelId: 'judge-model' }),
      );
    });

    it('throws NotFoundException (not a TypeError) when the post-rerun re-read is null (runcellsserv-1-6)', async () => {
      cellsRepo.findOne
        .mockResolvedValueOnce(
          makeCell({ status: EvalRunCellStatusENUM.PASSED }),
        )
        .mockResolvedValueOnce(null); // re-read vanished
      cellsRepo.query.mockResolvedValue([{ id: 'cell-1' }]);

      await expect(service.rerun('cell-1', 'run-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });
});
