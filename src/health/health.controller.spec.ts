import { ServiceUnavailableException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import { HealthController } from './health.controller.js';

describe('HealthController', () => {
  let controller: HealthController;
  let queryMock: jest.Mock;

  beforeEach(async () => {
    queryMock = jest.fn().mockResolvedValue([{ '?column?': 1 }]);
    const module = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        {
          provide: getDataSourceToken(),
          useValue: { query: queryMock },
        },
      ],
    }).compile();
    controller = module.get(HealthController);
  });

  it('liveness() returns { status: ok }', () => {
    expect(controller.liveness()).toEqual({ status: 'ok' });
  });

  it('legacy health() returns ok with service identifier', () => {
    const result = controller.health();
    expect(result.status).toBe('ok');
    expect(result.service).toBe('eval-svc');
  });

  it('readiness() resolves to { status: ok } when DB SELECT 1 succeeds', async () => {
    await expect(controller.readiness()).resolves.toEqual({ status: 'ok' });
    expect(queryMock).toHaveBeenCalledWith('SELECT 1');
  });

  it('readiness() throws ServiceUnavailableException when DB query rejects', async () => {
    queryMock.mockRejectedValueOnce(new Error('connection refused'));
    await expect(controller.readiness()).rejects.toMatchObject({
      constructor: ServiceUnavailableException,
    });
    await expect(
      (async () => {
        queryMock.mockRejectedValueOnce(new Error('boom'));
        await controller.readiness();
      })(),
    ).rejects.toThrow(/Database not ready: boom/);
  });
});
