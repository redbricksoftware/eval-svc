import { ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-type.enum';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { UpdateTestCaseDTO } from '@redbricksoftware/eval-svc-shared-dto/eval/test-case.dto';
import { TestCasesService } from './test-cases.service.js';
import { TestCaseEntity } from './entities/test-case.entity.js';
import { evalDataSource } from '../data-source.js';

describe('TestCasesService', () => {
  let service: TestCasesService;

  beforeAll(async () => {
    // Defensive guard: this suite drops + recreates tables and DELETEs rows.
    // If env wiring is wrong (NODE_ENV not set before data-source.ts is imported)
    // the data source falls back to the DEV database `kineticflux_eval` and the
    // destructive ops silently wipe live dev data. Fail loud instead.
    const dbName = (evalDataSource.options as { database?: string }).database;
    if (dbName !== 'kineticflux_eval_test') {
      throw new Error(
        `Refusing to run TestCasesService spec against database "${dbName}". ` +
          `Expected "kineticflux_eval_test". Set NODE_ENV=test before invoking jest ` +
          `(see package.json "test" script) so evalDataSource picks the test DB at import time.`,
      );
    }
    if (!evalDataSource.isInitialized) await evalDataSource.initialize();
    // Build the schema via migrations, NOT synchronize(true). synchronize
    // derives DDL from entities and silently skips migrations, masking
    // ordering bugs (memory: "TypeORM synchronize masks migration ordering").
    // dropDatabase() clears any prior schema so runMigrations() starts clean.
    await evalDataSource.dropDatabase();
    await evalDataSource.runMigrations();
  });

  afterAll(async () => {
    if (evalDataSource.isInitialized) await evalDataSource.destroy();
  });

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      imports: [
        TypeOrmModule.forRoot({
          ...evalDataSource.options,
          autoLoadEntities: true,
        }),
        TypeOrmModule.forFeature([TestCaseEntity]),
      ],
      providers: [TestCasesService],
    }).compile();

    service = module.get(TestCasesService);
    await evalDataSource.query('DELETE FROM test_cases');
  });

  const fixture = () => ({
    name: 'invoice-from-email',
    description: 'Map a free-text email to invoice JSON',
    systemPrompt: 'You are a billing assistant. Output JSON.',
    userPrompt: 'Convert this email to invoice JSON.',
    inputData: 'Hey, bill Acme Corp $2,400 for renewal due May 31.',
    evalType: EvalTypeENUM.JSON_EXACT,
    expectedJson: { customer_name: 'Acme Corp', amount_usd: 2400 },
    evalPrompt: undefined,
    models: [
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-5-6' },
    ],
    tags: ['billing'],
    enabled: true,
  });

  it('creates a test case', async () => {
    const created = await service.create(fixture(), 'user-1');
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.name).toBe('invoice-from-email');
    expect(created.evalType).toBe(EvalTypeENUM.JSON_EXACT);
    expect(created.createdBy).toBe('user-1');
    expect(created.models).toHaveLength(1);
  });

  it('rejects when invariants violated (RUBRIC with expectedJson)', async () => {
    const f = {
      ...fixture(),
      evalType: EvalTypeENUM.RUBRIC,
      expectedJson: { x: 1 },
      evalPrompt: 'judge',
    };
    await expect(service.create(f, 'user-1')).rejects.toThrow(
      /expectedJson must be null/,
    );
  });

  it('rejects duplicate name', async () => {
    await service.create(fixture(), 'user-1');
    await expect(service.create(fixture(), 'user-1')).rejects.toThrow(/name/);
  });

  it('finds a test case by id', async () => {
    const created = await service.create(fixture(), 'user-1');
    const found = await service.findById(created.id);
    expect(found.id).toBe(created.id);
    expect(found.systemPrompt).toBe(fixture().systemPrompt);
  });

  it('throws NotFound on missing id', async () => {
    await expect(
      service.findById('00000000-0000-0000-0000-000000000000'),
    ).rejects.toThrow(/not found/i);
  });

  it('lists test cases with cursor pagination', async () => {
    for (let i = 0; i < 3; i++) {
      const f = { ...fixture(), name: `case-${i}` };
      await service.create(f, 'user-1');
    }
    const page1 = await service.findAll({ limit: 2 });
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await service.findAll({
      limit: 2,
      cursor: page1.nextCursor!,
    });
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
  });

  it('filters by tags', async () => {
    const a = { ...fixture(), name: 'a', tags: ['billing'] };
    await service.create(a, 'user-1');
    const b = { ...fixture(), name: 'b', tags: ['email'] };
    await service.create(b, 'user-1');
    const billing = await service.findAll({ tags: ['billing'] });
    expect(billing.items).toHaveLength(1);
    expect(billing.items[0].name).toBe('a');
  });

  it('treats LIKE wildcards in the search term literally (XC-injection-sandbox-F9)', async () => {
    await service.create({ ...fixture(), name: '50% off promo' }, 'user-1');
    await service.create({ ...fixture(), name: 'plain case' }, 'user-1');
    await service.create({ ...fixture(), name: 'a_b underscore' }, 'user-1');

    // A bare '%' must NOT match every row (escaped → literal percent).
    const pct = await service.findAll({ search: '%' });
    expect(pct.items).toHaveLength(1);
    expect(pct.items[0].name).toBe('50% off promo');

    // '_' must match a literal underscore, not any single char.
    const underscore = await service.findAll({ search: 'a_b' });
    expect(underscore.items).toHaveLength(1);
    expect(underscore.items[0].name).toBe('a_b underscore');

    // A normal term still matches case-insensitively across name/description.
    const plain = await service.findAll({ search: 'PLAIN' });
    expect(plain.items).toHaveLength(1);
    expect(plain.items[0].name).toBe('plain case');
  });

  it('updates a test case', async () => {
    const created = await service.create(fixture(), 'user-1');
    const updated = await service.update(
      created.id,
      { description: 'Updated' },
      'user-2',
    );
    expect(updated.description).toBe('Updated');
    expect(updated.updatedBy).toBe('user-2');
  });

  it('does not clobber expectedJson when a PATCH omits it (class-instance DTO)', async () => {
    const created = await service.create(fixture(), 'user-1');
    // Simulate what the ValidationPipe (transform:true) hands the service: a
    // class instance where every declared optional property exists as
    // `undefined`. The update() guard must use `!== undefined`, not `'x' in
    // dto`, or it would null out the persisted expectedJson on a
    // description-only PATCH and break the JSON_EXACT invariant.
    const patch = new UpdateTestCaseDTO();
    patch.description = 'Updated';
    const updated = await service.update(created.id, patch, 'user-2');
    expect(updated.description).toBe('Updated');
    expect(updated.expectedJson).toEqual({
      customer_name: 'Acme Corp',
      amount_usd: 2400,
    });
  });

  it('clones a test case with a new name', async () => {
    const created = await service.create(fixture(), 'user-1');
    const cloned = await service.clone(
      created.id,
      'invoice-from-email-v2',
      'user-2',
    );
    expect(cloned.id).not.toBe(created.id);
    expect(cloned.name).toBe('invoice-from-email-v2');
    expect(cloned.systemPrompt).toBe(created.systemPrompt);
  });

  it('deletes a test case', async () => {
    const created = await service.create(fixture(), 'user-1');
    await service.delete(created.id);
    await expect(service.findById(created.id)).rejects.toThrow(/not found/i);
  });
});

// Sibling suite (no DB): the duplicate-name RACE only surfaces when two
// concurrent creates both pass the findOne pre-check and one loses at the DB
// unique index. That's not reproducible against a single-threaded real DB (the
// pre-check catches the second create first), so drive it with a mock em whose
// save() rejects with a 23505 while the pre-check returns null.
describe('TestCasesService — duplicate-name race (EVALSVC-BUG-021)', () => {
  function uniqueViolation(): QueryFailedError {
    const driverError = Object.assign(
      new Error('duplicate key value violates unique constraint'),
      { code: '23505' },
    );
    return new QueryFailedError(
      'INSERT INTO test_cases',
      undefined,
      driverError,
    );
  }

  const dto = {
    name: 'dup-name',
    description: null,
    systemPrompt: 'sys',
    userPrompt: 'user',
    inputData: 'input',
    evalType: EvalTypeENUM.JSON_EXACT,
    expectedJson: { a: 1 },
    expectedText: null,
    evalPrompt: null,
    models: [
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-5-6' },
    ],
    fieldOverrides: null,
    tags: [],
    enabled: true,
  };

  function buildService(save: jest.Mock): TestCasesService {
    const em = {
      findOne: jest.fn().mockResolvedValue(null), // pre-check passes (race)
      create: jest.fn((_entity: unknown, value: unknown) => value),
      save,
    };
    const repo = {
      manager: {
        transaction: (cb: (em: unknown) => Promise<unknown>) => cb(em),
      },
    } as unknown as Repository<TestCaseEntity>;
    return new TestCasesService(repo);
  }

  it('maps a 23505 unique violation on create() to a 409 (not a raw 500)', async () => {
    const save = jest.fn().mockRejectedValue(uniqueViolation());
    const service = buildService(save);

    await expect(service.create(dto as never, 'user-1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(save).toHaveBeenCalled();
  });

  it('re-throws a non-23505 save error unchanged', async () => {
    const other = new QueryFailedError(
      'INSERT',
      undefined,
      Object.assign(new Error('boom'), { code: '23502' }),
    );
    const save = jest.fn().mockRejectedValue(other);
    const service = buildService(save);

    await expect(service.create(dto as never, 'user-1')).rejects.toBe(other);
  });
});
