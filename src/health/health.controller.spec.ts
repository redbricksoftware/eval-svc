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
  });

  it('readiness() error message leaks NO DB detail (H17)', async () => {
    // The raw error carries a host/IP that must never reach the unauthenticated
    // caller; the response message is the generic 'Database not ready'.
    queryMock.mockRejectedValueOnce(
      new Error('connect ECONNREFUSED 10.0.4.55:5432'),
    );
    await expect(controller.readiness()).rejects.toThrow('Database not ready');

    queryMock.mockRejectedValueOnce(
      new Error('connect ECONNREFUSED 10.0.4.55:5432'),
    );
    try {
      await controller.readiness();
      throw new Error('expected readiness() to throw');
    } catch (e) {
      const message = (e as Error).message;
      expect(message).toBe('Database not ready');
      expect(message).not.toMatch(/10\.0\.4\.55/);
      expect(message).not.toMatch(/5432/);
      expect(message).not.toMatch(/ECONNREFUSED/);
    }
  });
});
