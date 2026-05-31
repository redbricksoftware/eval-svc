import type { ConfigService } from '@nestjs/config';
import { buildBullRootConfig } from './eval-queue.module.js';

/** Minimal ConfigService stub returning whatever env-like map is given. */
function fakeConfig(values: Record<string, string | undefined>): ConfigService {
  return {
    get: <T>(key: string): T | undefined => values[key] as T | undefined,
  } as unknown as ConfigService;
}

describe('eval-queue BullMQ root config', () => {
  const ORIGINAL_PREFIX = process.env.BULL_PREFIX;

  afterEach(() => {
    if (ORIGINAL_PREFIX === undefined) delete process.env.BULL_PREFIX;
    else process.env.BULL_PREFIX = ORIGINAL_PREFIX;
  });

  it('namespaces queues with a default prefix of "eval-svc"', () => {
    delete process.env.BULL_PREFIX;
    const cfg = buildBullRootConfig(fakeConfig({}));
    expect(cfg.prefix).toBe('eval-svc');
  });

  it('honors BULL_PREFIX when set', () => {
    process.env.BULL_PREFIX = 'eval-svc-staging';
    const cfg = buildBullRootConfig(fakeConfig({}));
    expect(cfg.prefix).toBe('eval-svc-staging');
  });

  it('still wires the Redis connection from ConfigService', () => {
    delete process.env.BULL_PREFIX;
    const cfg = buildBullRootConfig(
      fakeConfig({
        REDIS_HOST: 'redis.internal',
        REDIS_PORT: '6380',
        REDIS_PASSWORD: 'secret',
      }),
    );
    expect(cfg.connection).toMatchObject({
      host: 'redis.internal',
      port: 6380,
      password: 'secret',
    });
  });
});
