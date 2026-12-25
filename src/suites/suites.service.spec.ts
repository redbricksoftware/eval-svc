import { BadRequestException } from '@nestjs/common';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import type { Repository } from 'typeorm';
import type { TestCaseEntity } from '../test-cases/entities/test-case.entity.js';
import { SuitesService } from './suites.service.js';

describe('SuitesService', () => {
  let getRawMany: jest.Mock;
  let query: jest.Mock;
  let service: SuitesService;

  beforeEach(() => {
    getRawMany = jest.fn();
    query = jest.fn();
    const qb = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getRawMany,
    };
    const repo = {
      createQueryBuilder: jest.fn().mockReturnValue(qb),
      query,
    };
    service = new SuitesService(repo as unknown as Repository<TestCaseEntity>);
  });

  it('rejects missing, blank, or overly long tags', async () => {
    await expect(service.getSummary(undefined)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.getSummary('   ')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.getSummary('x'.repeat(65))).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('returns empty summary when no test cases match tag', async () => {
    getRawMany.mockResolvedValue([]);
    await expect(service.getSummary('microscope')).resolves.toEqual({
      tag: 'microscope',
      testCaseCount: 0,
      latestRunCount: 0,
      models: [],
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('aggregates passRate, errorRate, avgLatencyMs, and totalCostUsd per model', async () => {
    getRawMany.mockResolvedValue([{ id: 'tc-1' }, { id: 'tc-2' }]);
    query.mockResolvedValueOnce([{ count: '2' }]).mockResolvedValueOnce([
      {
        provider: EvalProviderENUM.GEMINI,
        modelId: 'gemini-2.5-flash',
        totalCells: '4',
        passedCells: '3',
        failedCells: '0',
        erroredCells: '1',
        avgLatencyMs: '250.5',
        totalCostUsd: '0.0125',
      },
    ]);

    const result = await service.getSummary('microscope');
    expect(result).toEqual({
      tag: 'microscope',
      testCaseCount: 2,
      latestRunCount: 2,
      models: [
        {
          provider: EvalProviderENUM.GEMINI,
          modelId: 'gemini-2.5-flash',
          totalCells: 4,
          passedCells: 3,
          failedCells: 0,
          erroredCells: 1,
          passRate: 0.75,
          errorRate: 0.25,
          avgLatencyMs: 250.5,
          totalCostUsd: 0.0125,
        },
      ],
    });
  });
});
