/* eslint-disable @typescript-eslint/unbound-method */
import { Test } from '@nestjs/testing';
import { TestCasesController } from './test-cases.controller';
import { TestCasesService } from './test-cases.service';
import { EvalInputTypeENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-input-type.enum';
import { EvalPresenceENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-presence.enum';
import { EvalMatcherENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-matcher.enum';

describe('TestCasesController', () => {
  let controller: TestCasesController;
  let service: jest.Mocked<TestCasesService>;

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
    service = module.get(TestCasesService);
  });

  const dto = () => ({
    name: 'x',
    inputType: EvalInputTypeENUM.JSON,
    inputs: { foo: 'bar' },
    expectedToolName: 'do_thing',
    expectedArgs: {},
    validationRules: {
      fields: [
        {
          path: '$.x',
          presence: EvalPresenceENUM.REQUIRED,
          matcher: EvalMatcherENUM.EQUALS,
          expected: 1,
        },
      ],
    },
    tools: [
      { name: 'do_thing', description: 'd', inputSchema: { type: 'object' } },
    ],
  });

  it('POST /test-cases delegates to service.create with userId from header', async () => {
    service.create.mockResolvedValue({ id: 'abc' } as never);
    const result = await controller.create(dto(), 'user-1');
    expect(service.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'x' }),
      'user-1',
    );
    expect(result).toEqual({ id: 'abc' });
  });

  it('GET /test-cases delegates to service.findAll with parsed query', async () => {
    service.findAll.mockResolvedValue({ items: [], nextCursor: null });
    await controller.findAll('billing,email', 'true', '50', undefined);
    expect(service.findAll).toHaveBeenCalledWith({
      tags: ['billing', 'email'],
      enabledOnly: true,
      limit: 50,
      cursor: undefined,
    });
  });

  it('GET /test-cases/:id delegates to service.findById', async () => {
    service.findById.mockResolvedValue({ id: 'abc' } as never);
    const result = await controller.findById('abc');
    expect(service.findById).toHaveBeenCalledWith('abc');
    expect(result).toEqual({ id: 'abc' });
  });

  it('PATCH /test-cases/:id delegates to service.update', async () => {
    service.update.mockResolvedValue({ id: 'abc' } as never);
    await controller.update('abc', { name: 'y' }, 'user-2');
    expect(service.update).toHaveBeenCalledWith('abc', { name: 'y' }, 'user-2');
  });

  it('POST /test-cases/:id/clone delegates to service.clone', async () => {
    service.clone.mockResolvedValue({ id: 'new' } as never);
    await controller.clone('abc', { name: 'new' }, 'user-3');
    expect(service.clone).toHaveBeenCalledWith('abc', 'new', 'user-3');
  });

  it('DELETE /test-cases/:id delegates to service.delete', async () => {
    service.delete.mockResolvedValue();
    await controller.delete('abc');
    expect(service.delete).toHaveBeenCalledWith('abc');
  });
});
