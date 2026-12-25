/**
 * Unit-level tests for the findAll() filter wiring in TestCasesService.
 * Uses a mock Repository so no DB connection is required.
 * Verifies Issue 2 fix: `search` and `evalType` query params are applied.
 */
import { FindOperator, FindOptionsWhere, Repository } from 'typeorm';
import {
  EvalOutputEnforcementENUM,
  EvalOutputFormatENUM,
  EvalTypeENUM,
} from '@redbricksoftware/eval-svc-sdk/types';
import { TestCasesService } from './test-cases.service.js';
import { TestCaseEntity } from './entities/test-case.entity.js';

interface FindCallArg {
  where: FindOptionsWhere<TestCaseEntity> | FindOptionsWhere<TestCaseEntity>[];
}

function makeRepo() {
  return {
    find: jest
      .fn<Promise<TestCaseEntity[]>, [FindCallArg]>()
      .mockResolvedValue([]),
    findOne: jest.fn(),
    save: jest.fn(),
    delete: jest.fn(),
    manager: {
      transaction: jest.fn(),
    },
  };
}

function getWhereArg(
  repo: ReturnType<typeof makeRepo>,
): FindOptionsWhere<TestCaseEntity> | FindOptionsWhere<TestCaseEntity>[] {
  return repo.find.mock.calls[0][0].where;
}

describe('TestCasesService.findAll — filter wiring (unit)', () => {
  let service: TestCasesService;
  let repo: ReturnType<typeof makeRepo>;

  beforeEach(() => {
    repo = makeRepo();
    service = new TestCasesService(
      repo as unknown as Repository<TestCaseEntity>,
    );
  });

  it('calls repo.find with no extra where clauses when no filters supplied', async () => {
    await service.findAll({});
    expect(repo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {},
      }),
    );
  });

  it('applies evalType to the where clause', async () => {
    await service.findAll({ evalType: EvalTypeENUM.JSON_EXACT });
    const where = getWhereArg(repo) as FindOptionsWhere<TestCaseEntity>;
    // with no search, where is a plain object
    expect(where).toMatchObject({ evalType: EvalTypeENUM.JSON_EXACT });
  });

  it('applies an escaped ILIKE Raw matcher on name and description (XC-injection-sandbox-F9)', async () => {
    await service.findAll({ search: 'invoice' });
    const where = getWhereArg(repo) as FindOptionsWhere<TestCaseEntity>[];
    // with search, where is an array of two branches
    expect(Array.isArray(where)).toBe(true);
    const [nameBranch, descBranch] = where;
    // The matcher is now a Raw FindOperator that emits ILIKE ... ESCAPE '~'
    // (ILike() has no ESCAPE clause, so a ~-escaped term needs Raw).
    const nameOp = nameBranch.name as FindOperator<unknown>;
    const descOp = descBranch.description as FindOperator<unknown>;
    expect(nameOp).toBeInstanceOf(FindOperator);
    expect(descOp).toBeInstanceOf(FindOperator);
    // getSql renders the SQL fragment given the column alias; assert the ESCAPE
    // clause is present so the ~ escape char is actually honored.
    expect(nameOp.getSql).toBeDefined();
    const nameSql = nameOp.getSql!('"name"');
    expect(nameSql).toContain('ILIKE');
    expect(nameSql).toContain("ESCAPE '~'");
  });

  it('escapes LIKE metacharacters in the search term (XC-injection-sandbox-F9)', async () => {
    await service.findAll({ search: '50%_off' });
    const where = getWhereArg(repo) as FindOptionsWhere<TestCaseEntity>[];
    const nameOp = where[0].name as FindOperator<unknown>;
    // The bound parameter wraps the term in %...% with `%` and `_` escaped as ~% / ~_.
    const params = nameOp.objectLiteralParameters as Record<string, string>;
    const term = Object.values(params)[0];
    // `%` → `~%` and `_` → `~_`; the outer `%...%` wildcards are intentional.
    expect(term).toBe('%50~%~_off%');
  });

  it('combines search and evalType — both branches carry evalType', async () => {
    await service.findAll({
      search: 'billing',
      evalType: EvalTypeENUM.RUBRIC,
    });
    const where = getWhereArg(repo) as FindOptionsWhere<TestCaseEntity>[];
    expect(Array.isArray(where)).toBe(true);
    for (const branch of where) {
      expect(branch.evalType).toBe(EvalTypeENUM.RUBRIC);
    }
  });

  it('combines search and enabledOnly — both branches carry enabled:true', async () => {
    await service.findAll({ search: 'test', enabledOnly: true });
    const where = getWhereArg(repo) as FindOptionsWhere<TestCaseEntity>[];
    expect(Array.isArray(where)).toBe(true);
    for (const branch of where) {
      expect(branch.enabled).toBe(true);
    }
  });

  it('returns paginated results with nextCursor when more items available', async () => {
    const items = Array.from({ length: 3 }, (_, i) => ({
      id: `id-${i}`,
      name: `case-${i}`,
      createdAt: new Date(),
      updatedAt: new Date(),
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
      webhookTokenHash: null,
      systemPrompt: '',
      userPrompt: '',
      inputData: '',
      models: [],
      tags: [],
      attachments: [],
      enabled: true,
      createdBy: null,
      updatedBy: null,
      description: null,
      expectedJson: null,
      expectedText: null,
      evalPrompt: null,
      fieldOverrides: null,
    })) as TestCaseEntity[];
    repo.find.mockResolvedValue(items); // returns limit+1 = 3 items for limit=2

    const result = await service.findAll({ limit: 2 });
    expect(result.items).toHaveLength(2);
    expect(result.nextCursor).toBe('id-1');
  });
});
