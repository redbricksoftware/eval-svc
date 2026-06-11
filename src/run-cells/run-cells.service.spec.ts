import {
  ConflictException,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-cell-status.enum';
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
  let queueService: { enqueueCell: jest.Mock };
  let runsService: {
    getById: jest.Mock;
    resetForRerun: jest.Mock;
  };
  let testCasesService: { findById: jest.Mock };
  let costGuard: { assertEstimateUnderCeiling: jest.Mock };

  beforeEach(() => {
    cellsRepo = {
      findOne: jest.fn(),
      find: jest.fn(),
      query: jest.fn(),
      save: jest.fn(),
      create: jest.fn((data: unknown) => data),
      manager: { transaction: jest.fn() },
    };
    queueService = { enqueueCell: jest.fn().mockResolvedValue(undefined) };
    runsService = {
      getById: jest.fn(),
      resetForRerun: jest.fn().mockResolvedValue(undefined),
    };
    testCasesService = { findById: jest.fn() };
    costGuard = {
      assertEstimateUnderCeiling: jest.fn().mockResolvedValue(undefined),
    };

    service = new RunCellsService(
      cellsRepo as never,
      queueService as never,
      runsService as never,
      testCasesService as never,
      costGuard as never,
    );
  });

  describe('addCellAndRun', () => {
    it('inserts a PENDING cell, bumps totalCells, resets counters, and enqueues in correct order', async () => {
      runsService.getById.mockResolvedValue({
        id: 'run-1',
        testCaseId: 'tc-1',
      });
      testCasesService.findById.mockResolvedValue({
        id: 'tc-1',
        models: [
          { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
          { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
        ],
      });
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

      // Call ORDER: save → query → update, then enqueueCell after transaction
      expect(emSave.mock.invocationCallOrder[0]).toBeLessThan(
        emQuery.mock.invocationCallOrder[0],
      );
      expect(emQuery.mock.invocationCallOrder[0]).toBeLessThan(
        emUpdate.mock.invocationCallOrder[0],
      );
      expect(emUpdate.mock.invocationCallOrder[0]).toBeLessThan(
        queueService.enqueueCell.mock.invocationCallOrder[0],
      );
    });

    it('throws ConflictException when a cell already exists for (provider, modelId)', async () => {
      runsService.getById.mockResolvedValue({
        id: 'run-1',
        testCaseId: 'tc-1',
      });
      testCasesService.findById.mockResolvedValue({
        id: 'tc-1',
        models: [
          { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
        ],
      });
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
    });

    it('throws BadRequestException when (provider, modelId) is not in testCase.models', async () => {
      runsService.getById.mockResolvedValue({
        id: 'run-1',
        testCaseId: 'tc-1',
      });
      testCasesService.findById.mockResolvedValue({
        id: 'tc-1',
        models: [{ provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' }],
      });

      await expect(
        service.addCellAndRun(
          'run-1',
          EvalProviderENUM.OLLAMA,
          'qwen3.6:latest',
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(cellsRepo.manager.transaction).not.toHaveBeenCalled();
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
      runsService.getById.mockResolvedValue({
        id: 'run-1',
        testCaseId: 'tc-1',
      });
      testCasesService.findById.mockResolvedValue({
        id: 'tc-1',
        models: [{ provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' }],
      });
      cellsRepo.findOne.mockResolvedValueOnce(null);
      costGuard.assertEstimateUnderCeiling.mockRejectedValue(
        new DryRunCostGuardError(99, 0.0001),
      );

      await expect(
        service.addCellAndRun('run-1', EvalProviderENUM.ANTHROPIC, 'claude-3'),
      ).rejects.toBeInstanceOf(DryRunCostGuardError);
      expect(cellsRepo.manager.transaction).not.toHaveBeenCalled();
      expect(queueService.enqueueCell).not.toHaveBeenCalled();
    });

    it('translates Postgres 23505 (unique_violation) to ConflictException', async () => {
      runsService.getById.mockResolvedValue({
        id: 'run-1',
        testCaseId: 'tc-1',
      });
      testCasesService.findById.mockResolvedValue({
        id: 'tc-1',
        models: [
          { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
        ],
      });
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
      // Cell was previously completed at attempt=0; rerun should enqueue with attempt=1.
      const completedCell = makeCell({ attempt: 0 });
      cellsRepo.findOne
        .mockResolvedValueOnce(completedCell) // initial lookup
        .mockResolvedValueOnce(makeCell({ attempt: 1 })); // post-update fetch
      cellsRepo.query.mockResolvedValue(undefined);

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
  });
});
