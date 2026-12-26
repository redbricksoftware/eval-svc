import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import {
  EvalOutputEnforcementENUM,
  EvalOutputFormatENUM,
  EvalProviderENUM,
  EvalTypeENUM,
} from '@redbricksoftware/eval-svc-sdk/types';
import { QueryFailedError, type Repository } from 'typeorm';
import type { TestCaseEntity } from './entities/test-case.entity.js';
import { TestCasesService } from './test-cases.service.js';

function makeDuplicateError(): QueryFailedError {
  return new QueryFailedError(
    'INSERT INTO test_cases ...',
    [],
    Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
    }),
  );
}

function makeEntity(overrides: Partial<TestCaseEntity> = {}): TestCaseEntity {
  const now = new Date('2026-12-01T00:00:00.000Z');
  return {
    id: '01900000-0000-7000-8000-000000000001',
    name: 'Invoice Extraction',
    description: 'desc',
    systemPrompt: 'sys',
    userPrompt: 'usr',
    inputData: '{"a":1}',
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
    expectedJson: { ok: true },
    expectedText: null,
    evalPrompt: null,
    models: [{ provider: EvalProviderENUM.OPENAI, modelId: 'gpt-4o-mini' }],
    fieldOverrides: null,
    tags: ['smoke'],
    attachments: [],
    enabled: true,
    createdBy: 'u-1',
    updatedBy: 'u-1',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeMockRepo() {
  const em = {
    findOne: jest.fn(),
    create: jest.fn((_cls: unknown, data: Partial<TestCaseEntity>) => ({
      ...data,
    })),
    save: jest.fn((entity: TestCaseEntity) => Promise.resolve(entity)),
  };
  const repo = {
    findOne: jest.fn(),
    find: jest.fn(),
    save: jest.fn((entity: TestCaseEntity) => Promise.resolve(entity)),
    delete: jest.fn(),
    manager: {
      transaction: jest.fn(async (cb: (m: typeof em) => Promise<unknown>) =>
        cb(em),
      ),
    },
  };
  return {
    repo: repo as unknown as Repository<TestCaseEntity>,
    mocks: repo,
    em,
  };
}

describe('TestCasesService (unit)', () => {
  const baseCreateDto = {
    name: 'Billing Check',
    systemPrompt: 'sys',
    userPrompt: 'usr',
    inputData: 'in',
    evalType: EvalTypeENUM.JSON_EXACT,
    expectedJson: { total: 42 },
    models: [{ provider: EvalProviderENUM.OPENAI, modelId: 'gpt-4o-mini' }],
  };

  describe('create()', () => {
    it('creates a JSON test case with default outputFormat/enforcement and computes nextScheduledRunAt when scheduled', async () => {
      const { repo, em } = makeMockRepo();
      em.findOne.mockResolvedValue(null);
      const service = new TestCasesService(repo);

      const dto = await service.create(
        {
          ...baseCreateDto,
          scheduleEnabled: true,
          scheduleCron: '0 * * * *',
          tags: ['billing'],
        },
        'user-1',
      );

      expect(dto.name).toBe('Billing Check');
      expect(dto.outputFormat).toBe(EvalOutputFormatENUM.JSON);
      expect(dto.outputEnforcement).toBe(EvalOutputEnforcementENUM.NONE);
      expect(dto.scheduleEnabled).toBe(true);
      expect(dto.nextScheduledRunAt).not.toBeNull();
      expect(dto.hasWebhookToken).toBe(false);
      expect(dto.createdBy).toBe('user-1');
    });

    it('defaults outputFormat to TEXT for text eval types', async () => {
      const { repo, em } = makeMockRepo();
      em.findOne.mockResolvedValue(null);
      const service = new TestCasesService(repo);

      const dto = await service.create(
        {
          ...baseCreateDto,
          evalType: EvalTypeENUM.TEXT_CLOSE,
          expectedJson: undefined,
          expectedText: 'hello',
        },
        null,
      );

      expect(dto.outputFormat).toBe(EvalOutputFormatENUM.TEXT);
      expect(dto.nextScheduledRunAt).toBeNull();
    });

    it('throws ConflictException when name already exists (pre-check)', async () => {
      const { repo, em } = makeMockRepo();
      em.findOne.mockResolvedValue(makeEntity());
      const service = new TestCasesService(repo);

      await expect(service.create(baseCreateDto, 'u-1')).rejects.toThrow(
        ConflictException,
      );
      expect(em.save).not.toHaveBeenCalled();
    });

    it('maps concurrent 23505 QueryFailedError to ConflictException (EVALSVC-BUG-021)', async () => {
      const { repo, em } = makeMockRepo();
      em.findOne.mockResolvedValue(null);
      em.save.mockRejectedValue(makeDuplicateError());
      const service = new TestCasesService(repo);

      await expect(service.create(baseCreateDto, 'u-1')).rejects.toThrow(
        ConflictException,
      );
    });

    it('rethrows non-23505 errors from save()', async () => {
      const { repo, em } = makeMockRepo();
      em.findOne.mockResolvedValue(null);
      em.save.mockRejectedValue(new Error('connection dropped'));
      const service = new TestCasesService(repo);

      await expect(service.create(baseCreateDto, 'u-1')).rejects.toThrow(
        'connection dropped',
      );
    });

    it('maps InvariantError to BadRequestException with field + message', async () => {
      const { repo } = makeMockRepo();
      const service = new TestCasesService(repo);

      await expect(
        service.create(
          {
            ...baseCreateDto,
            models: [],
          },
          'u-1',
        ),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('findById() & findAll()', () => {
    it('findById returns DTO or throws NotFoundException', async () => {
      const { repo, mocks } = makeMockRepo();
      const service = new TestCasesService(repo);

      mocks.findOne.mockResolvedValueOnce(makeEntity());
      const found = await service.findById('tc-1');
      expect(found.name).toBe('Invoice Extraction');

      mocks.findOne.mockResolvedValueOnce(null);
      await expect(service.findById('missing')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('findAll applies filters, escapes LIKE wildcards, and paginates with nextCursor', async () => {
      const { repo, mocks } = makeMockRepo();
      const service = new TestCasesService(repo);

      const e1 = makeEntity({ id: '01900000-0000-7000-8000-000000000001' });
      const e2 = makeEntity({ id: '01900000-0000-7000-8000-000000000002' });
      const e3 = makeEntity({ id: '01900000-0000-7000-8000-000000000003' });
      mocks.find.mockResolvedValue([e1, e2, e3]);

      const page = await service.findAll({
        tags: ['smoke'],
        search: '100%_test~x',
        evalType: EvalTypeENUM.JSON_EXACT,
        enabledOnly: true,
        limit: 2,
        cursor: '01900000-0000-7000-8000-000000000000',
      });

      expect(page.items).toHaveLength(2);
      expect(page.nextCursor).toBe(e2.id);

      const calls = mocks.find.mock.calls as Array<
        [{ take: number; where: Array<Record<string, unknown>> }]
      >;
      const findCall = calls[0][0];
      expect(findCall.take).toBe(3);
      expect(Array.isArray(findCall.where)).toBe(true);
      expect(findCall.where).toHaveLength(2);
      const searchOp = findCall.where[0].name as {
        objectLiteralParameters: Record<string, string>;
      };
      expect(searchOp.objectLiteralParameters.searchName).toBe(
        '%100~%~_test~~x%',
      );
    });

    it('findAll returns nextCursor: null when results fit within limit', async () => {
      const { repo, mocks } = makeMockRepo();
      mocks.find.mockResolvedValue([makeEntity()]);
      const service = new TestCasesService(repo);

      const page = await service.findAll({});
      expect(page.items).toHaveLength(1);
      expect(page.nextCursor).toBeNull();
    });
  });

  describe('update()', () => {
    it('throws NotFoundException when test case does not exist', async () => {
      const { repo, em } = makeMockRepo();
      em.findOne.mockResolvedValue(null);
      const service = new TestCasesService(repo);

      await expect(
        service.update('missing', { name: 'x' }, 'u-2'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ConflictException when renaming to an existing name', async () => {
      const { repo, em } = makeMockRepo();
      em.findOne
        .mockResolvedValueOnce(makeEntity({ name: 'Old Name' }))
        .mockResolvedValueOnce(makeEntity({ id: 'other', name: 'New Name' }));
      const service = new TestCasesService(repo);

      await expect(
        service.update('tc-1', { name: 'New Name' }, 'u-2'),
      ).rejects.toThrow(ConflictException);
    });

    it('updates fields, recomputes nextScheduledRunAt when schedule is enabled, and clears it when disabled', async () => {
      const { repo, em } = makeMockRepo();
      const entity = makeEntity({ scheduleEnabled: false, scheduleCron: null });
      em.findOne.mockResolvedValueOnce(entity).mockResolvedValueOnce(null);
      const service = new TestCasesService(repo);

      const updated = await service.update(
        entity.id,
        {
          name: 'Updated Name',
          description: 'updated',
          systemPrompt: 'sys2',
          userPrompt: 'usr2',
          inputData: 'in2',
          evalType: EvalTypeENUM.JSON_EXACT,
          outputFormat: EvalOutputFormatENUM.JSON,
          outputSchema: { type: 'object' },
          outputSample: '{}',
          outputEnforcement: EvalOutputEnforcementENUM.PROMPT,
          judgeModelProvider: null,
          judgeModelId: '  ',
          scheduleEnabled: true,
          scheduleCron: '*/15 * * * *',
          webhookEnabled: true,
          expectedJson: { a: 2 },
          expectedText: undefined,
          evalPrompt: undefined,
          models: [
            { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-3' },
          ],
          fieldOverrides: { ignore: ['id'] },
          tags: ['t1'],
          attachments: [],
          enabled: true,
        },
        'u-2',
      );

      expect(updated.name).toBe('Updated Name');
      expect(updated.judgeModelId).toBeNull();
      expect(updated.nextScheduledRunAt).not.toBeNull();
      expect(updated.updatedBy).toBe('u-2');

      em.findOne.mockResolvedValueOnce(entity);
      const disabled = await service.update(
        entity.id,
        { scheduleEnabled: false },
        'u-3',
      );
      expect(disabled.nextScheduledRunAt).toBeNull();
    });

    it('maps concurrent 23505 on update save to ConflictException', async () => {
      const { repo, em } = makeMockRepo();
      em.findOne.mockResolvedValue(makeEntity());
      em.save.mockRejectedValue(makeDuplicateError());
      const service = new TestCasesService(repo);

      await expect(
        service.update('tc-1', { description: 'race' }, 'u-1'),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('clone(), delete(), and webhook token management', () => {
    it('clones a test case with scheduleEnabled and webhookEnabled reset to false', async () => {
      const { repo, mocks, em } = makeMockRepo();
      mocks.findOne.mockResolvedValue(
        makeEntity({
          scheduleEnabled: true,
          scheduleCron: '0 * * * *',
          webhookEnabled: true,
          webhookTokenHash: 'hash',
        }),
      );
      em.findOne.mockResolvedValue(null);
      const service = new TestCasesService(repo);

      const cloned = await service.clone('tc-1', 'Cloned Case', 'u-9');
      expect(cloned.name).toBe('Cloned Case');
      expect(cloned.scheduleEnabled).toBe(false);
      expect(cloned.webhookEnabled).toBe(false);
      expect(cloned.hasWebhookToken).toBe(false);
    });

    it('delete removes row or throws NotFoundException when affected === 0', async () => {
      const { repo, mocks } = makeMockRepo();
      const service = new TestCasesService(repo);

      mocks.delete.mockResolvedValueOnce({ affected: 1 });
      await expect(service.delete('tc-1')).resolves.toBeUndefined();

      mocks.delete.mockResolvedValueOnce({ affected: 0 });
      await expect(service.delete('missing')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('rotateWebhookToken stores only SHA-256 hash and returns plaintext token + path', async () => {
      const { repo, mocks } = makeMockRepo();
      const entity = makeEntity();
      mocks.findOne.mockResolvedValueOnce(entity);
      const service = new TestCasesService(repo);

      const res = await service.rotateWebhookToken(entity.id, 'u-1');
      expect(res.token).toMatch(/^eval_wh_[0-9a-f]{48}$/);
      expect(res.webhookPath).toBe(`/webhooks/test-cases/${entity.id}/trigger`);
      expect(entity.webhookEnabled).toBe(true);
      expect(entity.webhookTokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(entity.webhookTokenHash).not.toBe(res.token);

      mocks.findOne.mockResolvedValueOnce(null);
      await expect(
        service.rotateWebhookToken('missing', 'u-1'),
      ).rejects.toThrow(NotFoundException);
    });

    it('revokeWebhookToken clears hash and disables webhook, or throws 404', async () => {
      const { repo, mocks } = makeMockRepo();
      const entity = makeEntity({
        webhookEnabled: true,
        webhookTokenHash: 'abc',
      });
      mocks.findOne.mockResolvedValueOnce(entity);
      const service = new TestCasesService(repo);

      await service.revokeWebhookToken(entity.id, 'u-2');
      expect(entity.webhookTokenHash).toBeNull();
      expect(entity.webhookEnabled).toBe(false);

      mocks.findOne.mockResolvedValueOnce(null);
      await expect(
        service.revokeWebhookToken('missing', 'u-2'),
      ).rejects.toThrow(NotFoundException);
    });

    it('findEntityForWebhook returns raw entity or null', async () => {
      const { repo, mocks } = makeMockRepo();
      const entity = makeEntity();
      mocks.findOne.mockResolvedValueOnce(entity);
      const service = new TestCasesService(repo);

      await expect(service.findEntityForWebhook(entity.id)).resolves.toBe(
        entity,
      );
    });
  });
});
