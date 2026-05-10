import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EvalTestCase } from '@kineticflux/shared-dto/dist/eval/eval-test-case.entity';
import { EvalTestCaseTool } from '@kineticflux/shared-dto/dist/eval/eval-test-case-tool.entity';
import { EvalInputTypeENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-input-type.enum';
import { EvalPresenceENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-presence.enum';
import { EvalMatcherENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-matcher.enum';
import { TestCasesService } from './test-cases.service';
import { evalDataSource } from '../data-source';

describe('TestCasesService', () => {
  let service: TestCasesService;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DB_NAME = 'kineticflux_eval_test';
    if (!evalDataSource.isInitialized) await evalDataSource.initialize();
    await evalDataSource.synchronize(true);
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
        TypeOrmModule.forFeature([EvalTestCase, EvalTestCaseTool]),
      ],
      providers: [TestCasesService],
    }).compile();

    service = module.get(TestCasesService);
    await evalDataSource.query('DELETE FROM test_case_tools');
    await evalDataSource.query('DELETE FROM test_cases');
  });

  const fixture = () => ({
    name: 'invoice-from-email',
    description: 'Map a free-text email to create_invoice',
    inputType: EvalInputTypeENUM.TEXT,
    inputs: { text: 'Bill Acme $2400' },
    expectedToolName: 'create_invoice',
    expectedArgs: { customer_name: 'Acme', amount_usd: 2400 },
    validationRules: {
      fields: [
        {
          path: '$.customer_name',
          presence: EvalPresenceENUM.REQUIRED,
          matcher: EvalMatcherENUM.EQUALS,
          expected: 'Acme',
        },
      ],
    },
    tags: ['billing'],
    tools: [
      {
        name: 'create_invoice',
        description: 'Creates an invoice',
        inputSchema: {
          type: 'object',
          properties: { customer_name: { type: 'string' } },
        },
      },
    ],
  });

  it('creates a test case with its tools', async () => {
    const created = await service.create(fixture(), 'user-1');
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.name).toBe('invoice-from-email');
    expect(created.tools).toHaveLength(1);
    expect(created.tools[0].name).toBe('create_invoice');
    expect(created.createdBy).toBe('user-1');
  });

  it('rejects create when no tool matches expectedToolName', async () => {
    const f = fixture();
    f.expectedToolName = 'send_email';
    await expect(service.create(f, 'user-1')).rejects.toThrow(
      /expectedToolName/,
    );
  });

  it('rejects duplicate name', async () => {
    await service.create(fixture(), 'user-1');
    await expect(service.create(fixture(), 'user-1')).rejects.toThrow(/name/);
  });

  it('finds a test case by id with tools loaded', async () => {
    const created = await service.create(fixture(), 'user-1');
    const found = await service.findById(created.id);
    expect(found.id).toBe(created.id);
    expect(found.tools).toHaveLength(1);
  });

  it('throws NotFound on missing id', async () => {
    await expect(
      service.findById('00000000-0000-0000-0000-000000000000'),
    ).rejects.toThrow(/not found/i);
  });

  it('lists test cases with cursor pagination', async () => {
    for (let i = 0; i < 3; i++) {
      const f = fixture();
      f.name = `case-${i}`;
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

  it('filters by tags and enabledOnly', async () => {
    const a = fixture();
    a.name = 'a';
    a.tags = ['billing'];
    await service.create(a, 'user-1');
    const b = fixture();
    b.name = 'b';
    b.tags = ['email'];
    await service.create(b, 'user-1');
    const billing = await service.findAll({ tags: ['billing'] });
    expect(billing.items).toHaveLength(1);
    expect(billing.items[0].name).toBe('a');
  });

  it('updates a test case and replaces tools when tools provided', async () => {
    const created = await service.create(fixture(), 'user-1');
    const updated = await service.update(
      created.id,
      {
        description: 'Updated',
        tools: [
          {
            name: 'create_invoice',
            description: 'NEW desc',
            inputSchema: { type: 'object' },
          },
        ],
      },
      'user-2',
    );
    expect(updated.description).toBe('Updated');
    expect(updated.tools).toHaveLength(1);
    expect(updated.tools[0].description).toBe('NEW desc');
    expect(updated.updatedBy).toBe('user-2');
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
    expect(cloned.tools).toHaveLength(1);
    expect(cloned.tools[0].testCaseId).toBe(cloned.id);
  });

  it('deletes a test case (cascades tools)', async () => {
    const created = await service.create(fixture(), 'user-1');
    await service.delete(created.id);
    await expect(service.findById(created.id)).rejects.toThrow(/not found/i);
  });
});
