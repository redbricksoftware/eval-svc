import 'reflect-metadata';
import {
  EvalProviderENUM,
  EvalRunCellStatusENUM,
  EvalTypeENUM,
} from '@redbricksoftware/eval-svc-sdk/types';
import type { Repository } from 'typeorm';
import type { CatalogService } from '../catalog/catalog.service.js';
import type { RunCellEntity } from '../run-cells/entities/run-cell.entity.js';
import type { RunsService } from '../runs/runs.service.js';
import type { TestCasesService } from '../test-cases/test-cases.service.js';
import { EvalAiTools } from './eval-ai.tools.js';

describe('EvalAiTools', () => {
  const testCases = {
    findAll: jest.fn(),
    findById: jest.fn(),
  };
  const runs = {
    getById: jest.fn(),
    listForTestCase: jest.fn(),
  };
  const cellsRepo = {
    find: jest.fn(),
  };
  const catalog = {
    getCatalog: jest.fn(),
  };

  let tools: EvalAiTools;

  beforeEach(() => {
    jest.clearAllMocks();
    tools = new EvalAiTools(
      testCases as unknown as TestCasesService,
      runs as unknown as RunsService,
      cellsRepo as unknown as Repository<RunCellEntity>,
      catalog as unknown as CatalogService,
    );
  });

  it('listTestCases delegates filters and applies default limit of 25', async () => {
    testCases.findAll.mockResolvedValue({ items: [], nextCursor: null });
    await tools.listTestCases({
      search: 'billing',
      evalType: EvalTypeENUM.RUBRIC,
      enabledOnly: true,
    });
    expect(testCases.findAll).toHaveBeenCalledWith({
      search: 'billing',
      evalType: EvalTypeENUM.RUBRIC,
      enabledOnly: true,
      limit: 25,
    });

    await tools.listTestCases({ limit: 5 });
    expect(testCases.findAll).toHaveBeenLastCalledWith({
      search: undefined,
      evalType: undefined,
      enabledOnly: undefined,
      limit: 5,
    });
  });

  it('getTestCase delegates to testCases.findById', async () => {
    const tc = { id: 'tc-1', name: 'Case' };
    testCases.findById.mockResolvedValue(tc);
    await expect(tools.getTestCase({ id: 'tc-1' })).resolves.toBe(tc);
    expect(testCases.findById).toHaveBeenCalledWith('tc-1');
  });

  it('getRun delegates to runs.getById', async () => {
    const run = { id: 'run-1', status: 'COMPLETED' };
    runs.getById.mockResolvedValue(run);
    await expect(tools.getRun({ id: 'run-1' })).resolves.toBe(run);
    expect(runs.getById).toHaveBeenCalledWith('run-1');
  });

  it('listRunsForTestCase applies default limit of 20', async () => {
    runs.listForTestCase.mockResolvedValue({ items: [], nextCursor: null });
    await tools.listRunsForTestCase({ testCaseId: 'tc-1' });
    expect(runs.listForTestCase).toHaveBeenCalledWith('tc-1', { limit: 20 });

    await tools.listRunsForTestCase({ testCaseId: 'tc-1', limit: 7 });
    expect(runs.listForTestCase).toHaveBeenLastCalledWith('tc-1', { limit: 7 });
  });

  it('listRunCells projects cell summaries without raw response bodies and caps at 200', async () => {
    cellsRepo.find.mockResolvedValue([
      {
        id: 'cell-1',
        provider: EvalProviderENUM.OPENAI,
        modelId: 'gpt-4o-mini',
        status: EvalRunCellStatusENUM.PASSED,
        tokensIn: 100,
        tokensOut: 40,
        latencyMs: 512,
        costUsd: 0.002,
        errorCode: null,
        errorMessage: null,
        judgeVerdict: { passed: true },
        rawOutput: 'should-not-leak',
      },
    ]);

    const res = await tools.listRunCells({ runId: 'run-1' });
    expect(cellsRepo.find).toHaveBeenCalledWith({
      where: { runId: 'run-1' },
      order: { provider: 'ASC', modelId: 'ASC' },
      take: 200,
    });
    expect(res).toEqual({
      runId: 'run-1',
      count: 1,
      cells: [
        {
          id: 'cell-1',
          provider: EvalProviderENUM.OPENAI,
          modelId: 'gpt-4o-mini',
          status: EvalRunCellStatusENUM.PASSED,
          tokensIn: 100,
          tokensOut: 40,
          latencyMs: 512,
          costUsd: 0.002,
          errorCode: null,
          errorMessage: null,
          judgeVerdict: { passed: true },
        },
      ],
    });
    expect('rawOutput' in (res.cells[0] as Record<string, unknown>)).toBe(
      false,
    );
  });

  it('getCatalog delegates to catalog.getCatalog', async () => {
    const cat = { providers: [] };
    catalog.getCatalog.mockResolvedValue(cat);
    await expect(tools.getCatalog()).resolves.toBe(cat);
    expect(catalog.getCatalog).toHaveBeenCalledTimes(1);
  });
});
