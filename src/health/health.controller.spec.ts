import { ServiceUnavailableException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import { HealthController } from './health.controller.js';
import { RedisHealthService } from '../workers/redis-health.service.js';

describe('HealthController', () => {
  let controller: HealthController;
  let queryMock: jest.Mock;
  let redisPingMock: jest.Mock;

  beforeEach(async () => {
    queryMock = jest.fn().mockResolvedValue([{ '?column?': 1 }]);
    redisPingMock = jest.fn().mockResolvedValue(undefined);
    const module = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        {
          provide: getDataSourceToken(),
          useValue: { query: queryMock },
        },
        {
          provide: RedisHealthService,
          useValue: { ping: redisPingMock },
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

  // RES-EVAL-2: /readyz previously checked only Postgres — a Redis outage
  // (which kills every BullMQ queue) still reported "ready", so an
  // orchestrator kept routing traffic to a pod that could never run an
  // eval-cell job.
  describe('Redis check (RES-EVAL-2)', () => {
    it('readiness() resolves to { status: ok } when both DB and Redis are healthy', async () => {
      await expect(controller.readiness()).resolves.toEqual({ status: 'ok' });
      expect(redisPingMock).toHaveBeenCalledTimes(1);
    });

    it('readiness() throws ServiceUnavailableException with a DISTINCT reason when Redis ping rejects (DB healthy)', async () => {
      redisPingMock.mockRejectedValueOnce(new Error('Redis ping timed out'));

      await expect(controller.readiness()).rejects.toMatchObject({
        constructor: ServiceUnavailableException,
      });
      redisPingMock.mockRejectedValueOnce(new Error('Redis ping timed out'));
      await expect(controller.readiness()).rejects.toThrow('Redis not ready');
    });

    it('readiness() Redis-down message leaks no host/IP detail', async () => {
      redisPingMock.mockRejectedValueOnce(
        new Error('connect ECONNREFUSED 10.0.4.99:6379'),
      );
      try {
        await controller.readiness();
        throw new Error('expected readiness() to throw');
      } catch (e) {
        const message = (e as Error).message;
        expect(message).toBe('Redis not ready');
        expect(message).not.toMatch(/10\.0\.4\.99/);
        expect(message).not.toMatch(/6379/);
        expect(message).not.toMatch(/ECONNREFUSED/);
      }
    });

    it('reports "Database not ready" (not Redis) when BOTH DB and Redis are down — DB check takes precedence', async () => {
      queryMock.mockRejectedValueOnce(new Error('connection refused'));
      redisPingMock.mockRejectedValueOnce(new Error('Redis ping timed out'));

      await expect(controller.readiness()).rejects.toThrow(
        'Database not ready',
      );
    });

    it('checks DB and Redis concurrently, not sequentially (both are called even if DB rejects)', async () => {
      queryMock.mockRejectedValueOnce(new Error('connection refused'));

      await expect(controller.readiness()).rejects.toThrow();

      expect(queryMock).toHaveBeenCalledTimes(1);
      expect(redisPingMock).toHaveBeenCalledTimes(1);
    });
  });
});
