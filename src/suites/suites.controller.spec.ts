import { jest } from '@jest/globals';
import { SuitesController } from './suites.controller.js';
import type { SuitesService } from './suites.service.js';

describe('SuitesController', () => {
  it('forwards optional tag filter to SuitesService.getSummary', async () => {
    const summary = {
      tag: 'smoke',
      testCaseCount: 2,
      latestRunCount: 2,
      models: [],
    };
    const getSummary = jest.fn(() => Promise.resolve(summary));
    const service = {
      getSummary,
    } as unknown as SuitesService;

    const controller = new SuitesController(service);
    await expect(controller.getSummary('smoke')).resolves.toEqual(summary);
    expect(getSummary).toHaveBeenCalledWith('smoke');
  });
});
