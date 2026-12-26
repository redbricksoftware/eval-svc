import { jest } from '@jest/globals';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalSettingsController } from './eval-settings.controller.js';
import type { EvalSettingsService } from './eval-settings.service.js';

describe('EvalSettingsController', () => {
  it('delegates getSettings, updateSettings, and testProvider to EvalSettingsService', async () => {
    const dto = { judgeModelId: 'gpt-4o' };
    const service = {
      getDTO: jest.fn(() => Promise.resolve(dto)),
      update: jest.fn(() => Promise.resolve({ ...dto, updated: true })),
      testProvider: jest.fn(() =>
        Promise.resolve({
          provider: EvalProviderENUM.OPENAI,
          ok: true,
          latencyMs: 12,
          message: 'ok',
        }),
      ),
    } as unknown as EvalSettingsService;

    const controller = new EvalSettingsController(service);
    await expect(controller.getSettings()).resolves.toEqual(dto);
    await expect(
      controller.updateSettings({ judgeModelId: 'gpt-4o' }),
    ).resolves.toMatchObject(dto);
    await expect(
      controller.testProvider({ provider: EvalProviderENUM.OPENAI }),
    ).resolves.toMatchObject({ ok: true });
  });
});
