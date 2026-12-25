import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AiModule, AiService } from '@nestjs/ai';
import { FakeModel } from '@nestjs/ai/testing';
import { UnauthorizedException } from '@nestjs/common';
import { CatalogService } from '../catalog/catalog.service.js';
import { InternalGuard } from '../guards/internal.guard.js';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity.js';
import { RunsService } from '../runs/runs.service.js';
import { TestCasesService } from '../test-cases/test-cases.service.js';
import { EvalAiTools } from './eval-ai.tools.js';

describe('EvalAiTools + InternalGuard (AiExecutionContext)', () => {
  it('enforces InternalGuard on ai execution contexts', () => {
    const guard = new InternalGuard();
    const dummyHandler = () => undefined;
    const makeCtx = (scopes?: string[]) =>
      ({
        getType: () => 'ai',
        getArgs: () => [{}, { scopes }],
        getArgByIndex: (i: number) => (i === 0 ? {} : { scopes }),
        getClass: () => EvalAiTools,
        getHandler: () => dummyHandler,
      }) as unknown as Parameters<InternalGuard['canActivate']>[0];

    expect(guard.canActivate(makeCtx(['internal']))).toBe(true);
    expect(() => guard.canActivate(makeCtx(['org']))).toThrow(
      UnauthorizedException,
    );
    expect(() => guard.canActivate(makeCtx())).toThrow(UnauthorizedException);
  });

  it('executes read-only @AgentFunction tools via FakeModel loop', async () => {
    const model = new FakeModel([
      { toolCalls: [{ name: 'eval_get_run', input: { id: 'run-1' } }] },
      'Run run-1 completed with 2 passing cells.',
    ]);

    const runs = {
      getById: jest
        .fn()
        .mockResolvedValue({ id: 'run-1', status: 'COMPLETED' }),
      listForTestCase: jest.fn(),
    };
    const testCases = {
      findAll: jest.fn(),
      findById: jest.fn(),
    };
    const cellsRepo = {
      find: jest.fn().mockResolvedValue([]),
    };
    const catalog = {
      getCatalog: jest.fn().mockResolvedValue({ providers: [] }),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AiModule.forRoot({ models: { default: model } })],
      providers: [
        InternalGuard,
        EvalAiTools,
        { provide: RunsService, useValue: runs },
        { provide: TestCasesService, useValue: testCases },
        { provide: getRepositoryToken(RunCellEntity), useValue: cellsRepo },
        { provide: CatalogService, useValue: catalog },
      ],
    }).compile();
    await moduleRef.init();

    const ai = moduleRef.get(AiService);
    const res = await ai.generateText({
      model,
      prompt: 'What happened to run-1?',
      tools: ['eval_get_run', 'eval_list_run_cells'],
      caller: { scopes: ['internal'] },
      maxSteps: 4,
    });

    expect(runs.getById).toHaveBeenCalledWith('run-1');
    expect(res.text).toContain('run-1 completed');
    await moduleRef.close();
  });
});
