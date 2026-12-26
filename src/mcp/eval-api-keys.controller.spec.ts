import { HEADERS_METADATA } from '@nestjs/common/constants.js';
import { jest } from '@jest/globals';
import { EvalApiKeysController } from './controllers/eval-api-keys.controller.js';
import type { EvalApiKeyService } from './services/eval-api-key.service.js';

describe('EvalApiKeysController', () => {
  it('sets Cache-Control: no-store on list, create, and revoke handlers', () => {
    const desc = [
      Object.getOwnPropertyDescriptor(EvalApiKeysController.prototype, 'list'),
      Object.getOwnPropertyDescriptor(
        EvalApiKeysController.prototype,
        'create',
      ),
      Object.getOwnPropertyDescriptor(
        EvalApiKeysController.prototype,
        'revoke',
      ),
    ];
    for (const d of desc) {
      const target = d?.value as object;
      const headers = Reflect.getMetadata(HEADERS_METADATA, target) as
        Array<{ name: string; value: string }> | undefined;
      expect(headers).toEqual(
        expect.arrayContaining([{ name: 'Cache-Control', value: 'no-store' }]),
      );
    }
  });

  it('delegates list, create, and revoke to EvalApiKeyService', async () => {
    const apiKeys = {
      list: jest.fn(() => Promise.resolve([{ id: 'k1', name: 'ci' }])),
      issue: jest.fn(() =>
        Promise.resolve({ id: 'k2', name: 'ops', plaintext: 'eval_mcp_x' }),
      ),
      revoke: jest.fn(() =>
        Promise.resolve({ id: 'k1', revokedAt: '2026-12-25T00:00:00Z' }),
      ),
    } as unknown as EvalApiKeyService;

    const controller = new EvalApiKeysController(apiKeys);
    expect(await controller.list()).toEqual([{ id: 'k1', name: 'ci' }]);
    expect(
      await controller.create({ name: 'ops', role: 'operator' }),
    ).toMatchObject({ id: 'k2' });
    expect(await controller.revoke('k1')).toMatchObject({ id: 'k1' });
  });
});
