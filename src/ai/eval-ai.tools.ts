import { Injectable, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { AgentFunction } from '@nestjs/ai';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { Repository } from 'typeorm';
import { z } from 'zod';
import { CatalogService } from '../catalog/catalog.service.js';
import { InternalGuard } from '../guards/internal.guard.js';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity.js';
import { RunsService } from '../runs/runs.service.js';
import { TestCasesService } from '../test-cases/test-cases.service.js';

const ListTestCasesSchema = z.object({
  search: z.string().optional().describe('Optional search text'),
  evalType: z.nativeEnum(EvalTypeENUM).optional(),
  enabledOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const IdSchema = z.object({
  id: z.string().describe('Entity UUID'),
});

const ListRunsForTestCaseSchema = z.object({
  testCaseId: z.string().describe('Test case UUID'),
  limit: z.number().int().min(1).max(50).optional(),
});

const ListRunCellsSchema = z.object({
  runId: z.string().describe('Run UUID'),
});

/**
 * Read-only `@AgentFunction()` tools for the optional `eval-svc` Copilot.
 * Reuses existing services and never modifies runs, cells, or test cases.
 */
@Injectable()
@UseGuards(InternalGuard)
export class EvalAiTools {
  constructor(
    private readonly testCases: TestCasesService,
    private readonly runs: RunsService,
    @InjectRepository(RunCellEntity)
    private readonly cellsRepo: Repository<RunCellEntity>,
    private readonly catalog: CatalogService,
  ) {}

  @AgentFunction({
    name: 'eval_list_test_cases',
    description:
      'List eval test cases with optional search, evalType, and enabledOnly filters.',
    inputSchema: ListTestCasesSchema,
    scopes: ['internal'],
  })
  async listTestCases(input: z.infer<typeof ListTestCasesSchema>) {
    return this.testCases.findAll({
      search: input.search,
      evalType: input.evalType,
      enabledOnly: input.enabledOnly,
      limit: input.limit ?? 25,
    });
  }

  @AgentFunction({
    name: 'eval_get_test_case',
    description: 'Fetch a single eval test case by its UUID.',
    inputSchema: IdSchema,
    scopes: ['internal'],
  })
  async getTestCase(input: z.infer<typeof IdSchema>) {
    return this.testCases.findById(input.id);
  }

  @AgentFunction({
    name: 'eval_get_run',
    description:
      'Fetch a single evaluation run and its summary status by UUID.',
    inputSchema: IdSchema,
    scopes: ['internal'],
  })
  async getRun(input: z.infer<typeof IdSchema>) {
    return this.runs.getById(input.id);
  }

  @AgentFunction({
    name: 'eval_list_runs_for_test_case',
    description: 'List recent evaluation runs for a given test case UUID.',
    inputSchema: ListRunsForTestCaseSchema,
    scopes: ['internal'],
  })
  async listRunsForTestCase(input: z.infer<typeof ListRunsForTestCaseSchema>) {
    return this.runs.listForTestCase(input.testCaseId, {
      limit: input.limit ?? 20,
    });
  }

  @AgentFunction({
    name: 'eval_list_run_cells',
    description:
      'List per-model cell outcomes, latencies, token usage, verdicts, and error codes for a run.',
    inputSchema: ListRunCellsSchema,
    scopes: ['internal'],
  })
  async listRunCells(input: z.infer<typeof ListRunCellsSchema>) {
    const cells = await this.cellsRepo.find({
      where: { runId: input.runId },
      order: { provider: 'ASC', modelId: 'ASC' },
      take: 200,
    });
    return {
      runId: input.runId,
      count: cells.length,
      cells: cells.map((c) => ({
        id: c.id,
        provider: c.provider,
        modelId: c.modelId,
        status: c.status,
        tokensIn: c.tokensIn,
        tokensOut: c.tokensOut,
        latencyMs: c.latencyMs,
        costUsd: c.costUsd,
        errorCode: c.errorCode,
        errorMessage: c.errorMessage,
        judgeVerdict: c.judgeVerdict,
      })),
    };
  }

  @AgentFunction({
    name: 'eval_get_catalog',
    description:
      'Return available evaluation providers and model catalog entries.',
    scopes: ['internal'],
  })
  async getCatalog() {
    return this.catalog.getCatalog();
  }
}
