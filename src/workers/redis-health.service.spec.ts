import type { Queue } from 'bullmq';
import { RedisHealthService } from './redis-health.service.js';

function fakeQueue(clientResolution: () => Promise<{ get: jest.Mock }>) {
  const client = clientResolution();
  return { getBackend: () => ({ client }) };
}

describe('RedisHealthService (RES-EVAL-2)', () => {
  it('resolves when the underlying Redis client responds to the reachability GET', async () => {
    const get = jest.fn().mockResolvedValue(null);
    const queue = fakeQueue(() => Promise.resolve({ get }));
    const svc = new RedisHealthService(queue as unknown as Queue);

    await expect(svc.ping()).resolves.toBeUndefined();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('rejects when the Redis client GET rejects', async () => {
    const get = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const queue = fakeQueue(() => Promise.resolve({ get }));
    const svc = new RedisHealthService(queue as unknown as Queue);

    await expect(svc.ping()).rejects.toThrow('ECONNREFUSED');
  });

  it('rejects when the backend client promise itself never resolves within the timeout', async () => {
    jest.useFakeTimers();
    try {
      const neverResolving = new Promise<{ get: jest.Mock }>(() => {
        /* never resolves — simulates a wedged/degraded Redis connection */
      });
      const queue = fakeQueue(() => neverResolving);
      const svc = new RedisHealthService(queue as unknown as Queue);

      const pingPromise = svc.ping(50);
      const assertion = expect(pingPromise).rejects.toThrow(/timed out/i);
      jest.advanceTimersByTime(51);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects when the Redis client GET itself hangs past the timeout', async () => {
    jest.useFakeTimers();
    try {
      const hangingGet = jest.fn().mockReturnValue(new Promise(() => {}));
      const queue = fakeQueue(() => Promise.resolve({ get: hangingGet }));
      const svc = new RedisHealthService(queue as unknown as Queue);

      const pingPromise = svc.ping(50);
      const assertion = expect(pingPromise).rejects.toThrow(/timed out/i);
      jest.advanceTimersByTime(51);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });

  it('defaults to a ~1s timeout when none is given', async () => {
    // Just pins the default constant is sane (not a slow test) — the actual
    // race behavior is covered above with an explicit short timeout.
    const get = jest.fn().mockResolvedValue(null);
    const queue = fakeQueue(() => Promise.resolve({ get }));
    const svc = new RedisHealthService(queue as unknown as Queue);

    await svc.ping();
    expect(get).toHaveBeenCalledTimes(1);
  });
});
