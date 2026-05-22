import { ConflictException, NotFoundException, BadRequestException } from '@nestjs/common';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-cell-status.enum';
import { RunCellsService } from './run-cells.service';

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
  };
  let queueService: { enqueueCell: jest.Mock };
  let runsService: {
    getById: jest.Mock;
    resetForRerun: jest.Mock;
    incrementTotalCells: jest.Mock;
  };
  let testCasesService: { findById: jest.Mock };

  beforeEach(() => {
    cellsRepo = {
      findOne: jest.fn(),
      find: jest.fn(),
      query: jest.fn(),
      save: jest.fn(),
      create: jest.fn((data) => data),
    };
    queueService = { enqueueCell: jest.fn().mockResolvedValue(undefined) };
    runsService = {
      getById: jest.fn(),
      resetForRerun: jest.fn().mockResolvedValue(undefined),
      incrementTotalCells: jest.fn().mockResolvedValue(undefined),
    };
    testCasesService = { findById: jest.fn() };

    service = new RunCellsService(
      cellsRepo as never,
      queueService as never,
      runsService as never,
      testCasesService as never,
    );
  });

  describe('addCellAndRun', () => {
    it('inserts a PENDING cell, bumps totalCells, resets counters, and enqueues', async () => {
      runsService.getById.mockResolvedValue({ id: 'run-1', testCaseId: 'tc-1' });
      testCasesService.findById.mockResolvedValue({
        id: 'tc-1',
        models: [
          { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
          { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
        ],
      });
      cellsRepo.findOne.mockResolvedValueOnce(null);
      cellsRepo.save.mockImplementation(async (data) => data);
      cellsRepo.findOne.mockResolvedValueOnce(
        makeCell({ provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' }),
      );

      const result = await service.addCellAndRun(
        'run-1',
        EvalProviderENUM.OLLAMA,
        'qwen3.6:latest',
      );

      expect(cellsRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: 'run-1',
          provider: EvalProviderENUM.OLLAMA,
          modelId: 'qwen3.6:latest',
          status: EvalRunCellStatusENUM.PENDING,
        }),
      );
      expect(runsService.incrementTotalCells).toHaveBeenCalledWith('run-1', 1);
      expect(runsService.resetForRerun).toHaveBeenCalledWith('run-1');
      expect(queueService.enqueueCell).toHaveBeenCalledWith(
        expect.objectContaining({ runId: 'run-1' }),
        EvalProviderENUM.OLLAMA,
      );
      expect(result.provider).toBe(EvalProviderENUM.OLLAMA);
    });

    it('throws ConflictException when a cell already exists for (provider, modelId)', async () => {
      runsService.getById.mockResolvedValue({ id: 'run-1', testCaseId: 'tc-1' });
      testCasesService.findById.mockResolvedValue({
        id: 'tc-1',
        models: [{ provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' }],
      });
      cellsRepo.findOne.mockResolvedValueOnce(
        makeCell({ provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' }),
      );

      await expect(
        service.addCellAndRun('run-1', EvalProviderENUM.OLLAMA, 'qwen3.6:latest'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(cellsRepo.save).not.toHaveBeenCalled();
      expect(queueService.enqueueCell).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when (provider, modelId) is not in testCase.models', async () => {
      runsService.getById.mockResolvedValue({ id: 'run-1', testCaseId: 'tc-1' });
      testCasesService.findById.mockResolvedValue({
        id: 'tc-1',
        models: [{ provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' }],
      });

      await expect(
        service.addCellAndRun('run-1', EvalProviderENUM.OLLAMA, 'qwen3.6:latest'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(cellsRepo.save).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when run does not exist', async () => {
      runsService.getById.mockRejectedValue(new NotFoundException('run not found'));
      await expect(
        service.addCellAndRun('bad-run', EvalProviderENUM.OLLAMA, 'qwen3.6:latest'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
