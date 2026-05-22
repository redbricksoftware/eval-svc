import { NotFoundException } from '@nestjs/common';
import { EvalRunStatusENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-status.enum';
import { EvalRunKindENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-run-kind.enum';
import { EvalTypeENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-type.enum';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { RunsService } from './runs.service';
import { TestCasesService } from '../test-cases/test-cases.service';
import { EvalCellQueueService } from '../workers/eval-cell-queue.service';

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
  let queueService: jest.Mocked<Pick<EvalCellQueueService, 'enqueueCell'>>;

  beforeEach(() => {
    const mockManager = {
      create: jest.fn((_, data) => data),
      save: jest.fn(),
      findOne: jest.fn(),
    };
    runsRepo = {
      findOne: jest.fn(),
      update: jest.fn(),
      createQueryBuilder: jest.fn(),
      manager: {
        transaction: jest.fn().mockImplementation((fn) => fn(mockManager)),
      },
      query: jest.fn(),
    };
    cellsRepo = {
      find: jest.fn().mockResolvedValue([
        { id: 'cell-1', runId: 'run-1' },
        { id: 'cell-2', runId: 'run-1' },
      ]),
      save: jest.fn(),
    };
    testCasesService = {
      findById: jest.fn().mockResolvedValue(makeTestCase()),
    };
    queueService = { enqueueCell: jest.fn().mockResolvedValue(undefined) };

    service = new RunsService(
      runsRepo as never,
      cellsRepo as never,
      testCasesService as never,
      queueService as never,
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

  describe('finalize', () => {
    // M2 fix: finalize now uses a single atomic UPDATE query rather than a
    // findOne + update pair. Tests assert on runsRepo.query instead of
    // runsRepo.update, and verify the correct enum values are passed.

    it('issues a single UPDATE query for COMPLETED case', async () => {
      runsRepo.query.mockResolvedValue([]);
      await service.finalize('run-1');
      expect(runsRepo.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE runs'),
        expect.arrayContaining([
          'run-1',
          EvalRunStatusENUM.FAILED,
          EvalRunStatusENUM.COMPLETED,
        ]),
      );
      // Should not use the old two-step path
      expect(runsRepo.update).not.toHaveBeenCalled();
    });

    it('uses FAILED status value as the CASE branch for all-errored runs', async () => {
      // The SQL CASE logic lives in the DB; the service just passes the enum
      // values in the right positional slots: $2 = FAILED, $3 = COMPLETED.
      // Verify the parameter order is correct regardless of DB result.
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
  });
});
