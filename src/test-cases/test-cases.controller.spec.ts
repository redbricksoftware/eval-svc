import { Test } from '@nestjs/testing';
import { EvalTypeENUM } from '@kineticflux/shared-dto/enums/eval-type.enum';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { TestCasesController } from './test-cases.controller.js';
import { TestCasesService } from './test-cases.service.js';

// Each method is a plain jest.Mock rather than jest.Mocked<TestCasesService>:
// the latter intersects the original method signature (with its implicit
// `this`), which trips @typescript-eslint/unbound-method on `expect(service.x)`.
type MockedTestCasesService = Record<
  'create' | 'findById' | 'findAll' | 'update' | 'clone' | 'delete',
  jest.Mock
>;

describe('TestCasesController', () => {
  let controller: TestCasesController;
  let service: MockedTestCasesService;

  const dto = () => ({
    name: 'x',
    systemPrompt: 'sp',
    userPrompt: 'up',
    inputData: 'id',
    evalType: EvalTypeENUM.JSON_EXACT,
    expectedJson: { a: 1 },
    models: [{ provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' }],
  });

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      controllers: [TestCasesController],
      providers: [
        {
          provide: TestCasesService,
          useValue: {
            create: jest.fn(),
            findById: jest.fn(),
            findAll: jest.fn(),
            update: jest.fn(),
            clone: jest.fn(),
            delete: jest.fn(),
          },
        },
      ],
    }).compile();
    controller = module.get(TestCasesController);
    service = module.get<TestCasesService, MockedTestCasesService>(
      TestCasesService,
    );
  });

  it('POST /test-cases delegates to service.create', async () => {
    service.create.mockResolvedValue({ id: 'abc' });
    const result = await controller.create(dto(), 'user-1');
    expect(service.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'x' }),
      'user-1',
    );
    expect(result).toEqual({ id: 'abc' });
  });

  it('GET /test-cases delegates to service.findAll', async () => {
    service.findAll.mockResolvedValue({ items: [], nextCursor: null });
    await controller.findAll(
      'billing,email',
      undefined,
      undefined,
      'true',
      '50',
      undefined,
    );
    expect(service.findAll).toHaveBeenCalledWith(
      expect.objectContaining({
        tags: ['billing', 'email'],
        enabledOnly: true,
        limit: 50,
      }),
    );
  });

  it('GET /test-cases forwards a valid evalType filter', async () => {
    service.findAll.mockResolvedValue({ items: [], nextCursor: null });
    await controller.findAll(
      undefined,
      undefined,
      EvalTypeENUM.RUBRIC,
      undefined,
      undefined,
      undefined,
    );
    expect(service.findAll).toHaveBeenCalledWith(
      expect.objectContaining({ evalType: EvalTypeENUM.RUBRIC }),
    );
  });

  it('GET /test-cases rejects an unknown evalType with 400 (M8)', () => {
    expect(() =>
      controller.findAll(
        undefined,
        undefined,
        'BOGUS_TYPE',
        undefined,
        undefined,
        undefined,
      ),
    ).toThrow(/invalid evalType/);
    expect(service.findAll).not.toHaveBeenCalled();
  });

  it('GET /test-cases/:id delegates to service.findById', async () => {
    service.findById.mockResolvedValue({ id: 'abc' });
    const result = await controller.findById('abc');
    expect(service.findById).toHaveBeenCalledWith('abc');
    expect(result).toEqual({ id: 'abc' });
  });

  it('PATCH /test-cases/:id delegates to service.update', async () => {
    service.update.mockResolvedValue({ id: 'abc' });
    await controller.update('abc', { name: 'y' }, 'user-2');
    expect(service.update).toHaveBeenCalledWith('abc', { name: 'y' }, 'user-2');
  });

  it('POST /test-cases/:id/clone delegates to service.clone', async () => {
    service.clone.mockResolvedValue({ id: 'new' });
    await controller.clone('abc', { name: 'new' }, 'user-3');
    expect(service.clone).toHaveBeenCalledWith('abc', 'new', 'user-3');
  });

  it('DELETE /test-cases/:id delegates to service.delete', async () => {
    service.delete.mockResolvedValue(undefined);
    await controller.delete('abc');
    expect(service.delete).toHaveBeenCalledWith('abc');
  });
});
