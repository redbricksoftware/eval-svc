import { jest } from '@jest/globals';
import { CatalogController } from './catalog.controller.js';
import type { CatalogService } from './catalog.service.js';

describe('CatalogController', () => {
  it('delegates getCatalog and refreshOllama to CatalogService', async () => {
    const getCatalog = jest.fn(() => Promise.resolve({ providers: [] }));
    const refreshOllamaCache = jest.fn(() => Promise.resolve(undefined));
    const service = {
      getCatalog,
      refreshOllamaCache,
    } as unknown as CatalogService;

    const controller = new CatalogController(service);
    await expect(controller.getCatalog()).resolves.toEqual({ providers: [] });
    await expect(controller.refreshOllama()).resolves.toBeUndefined();
    expect(getCatalog).toHaveBeenCalledTimes(1);
    expect(refreshOllamaCache).toHaveBeenCalledTimes(1);
  });
});
