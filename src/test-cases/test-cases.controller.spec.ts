import { Test } from '@nestjs/testing';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { TestCasesController } from './test-cases.controller.js';
import { TestCasesService } from './test-cases.service.js';

// Each method is a plain jest.Mock rather than jest.Mocked<TestCasesService>:
// the latter intersects the original method signature (with its implicit
// `this`), which trips @typescript-eslint/unbound-method on `expect(service.x)`.
type MockedTestCasesService = Record<
  | 'create'
  | 'findById'
  | 'findAll'
  | 'update'
  | 'clone'
  | 'delete'
  | 'rotateWebhookToken'
  | 'revokeWebhookToken',
  jest.Mock
>;

describe('TestCasesController — reads X-Kf-User-Id (ASMISC-18-evalsvc)', () => {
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
            rotateWebhookToken: jest.fn(),
            revokeWebhookToken: jest.fn(),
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
    // UserIdHeaderPipe (eval-svc-6) validates the raw header — supply a real UUID.
    const userId = '018f1234-5678-7abc-8def-000000000001';
    const result = await controller.create(dto(), userId);
    expect(service.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'x' }),
      userId,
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

  it('GET /test-cases rejects a non-integer limit with 400 (EVALSVC-BUG-015)', () => {
    expect(() =>
      controller.findAll(
        undefined,
        undefined,
        undefined,
        undefined,
        'abc',
        undefined,
      ),
    ).toThrow(/invalid limit/);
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
    const userId = '018f1234-5678-7abc-8def-000000000002';
    await controller.update('abc', { name: 'y' }, userId);
    expect(service.update).toHaveBeenCalledWith('abc', { name: 'y' }, userId);
  });

  it('POST /test-cases/:id/clone delegates to service.clone', async () => {
    service.clone.mockResolvedValue({ id: 'new' });
    const userId = '018f1234-5678-7abc-8def-000000000003';
    await controller.clone('abc', { name: 'new' }, userId);
    expect(service.clone).toHaveBeenCalledWith('abc', 'new', userId);
  });

  it('DELETE /test-cases/:id delegates to service.delete', async () => {
    service.delete.mockResolvedValue(undefined);
    await controller.delete('abc');
    expect(service.delete).toHaveBeenCalledWith('abc');
  });

  it('GET /test-cases rejects an invalid UUID cursor with 400', () => {
    expect(() =>
      controller.findAll(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'not-a-uuid',
      ),
    ).toThrow(/valid UUID/);
  });

  it('webhook token rotate/revoke routes delegate with parsed X-Kf-User-Id', async () => {
    const userId = '018f1234-5678-7abc-8def-000000000004';
    service.rotateWebhookToken.mockResolvedValue({
      token: 'tok',
      webhookPath: '/webhooks/test-cases/abc/trigger',
    });
    service.revokeWebhookToken.mockResolvedValue(undefined);

    await controller.rotateWebhookToken('abc', userId);
    expect(service.rotateWebhookToken).toHaveBeenCalledWith('abc', userId);

    await controller.revokeWebhookToken('abc', userId);
    expect(service.revokeWebhookToken).toHaveBeenCalledWith('abc', userId);
  });
});
