import type { ConfigService } from '@nestjs/config';
import type { DynamicModule } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants.js';
import {
  buildBullRootConfig,
  CELL_JOB_DEFAULTS,
  EvalQueueModule,
} from './eval-queue.module.js';

// Not exported by the package, see bull.constants.js of @nestjs/bullmq.
const BULL_EXTRA_OPTIONS_TOKEN = 'BULLMQ_EXTRA_OPTIONS';

/** Minimal ConfigService stub returning whatever env-like map is given. */
function fakeConfig(values: Record<string, string | undefined>): ConfigService {
  return {
    get: <T>(key: string): T | undefined => values[key] as T | undefined,
  } as unknown as ConfigService;
}

describe('eval-queue BullMQ root config', () => {
  const ORIGINAL_PREFIX = process.env.BULL_PREFIX;
  const ORIGINAL_TLS = process.env.REDIS_TLS;

  afterEach(() => {
    if (ORIGINAL_PREFIX === undefined) delete process.env.BULL_PREFIX;
    else process.env.BULL_PREFIX = ORIGINAL_PREFIX;
    if (ORIGINAL_TLS === undefined) delete process.env.REDIS_TLS;
    else process.env.REDIS_TLS = ORIGINAL_TLS;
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

  it('omits tls by default (plaintext localhost dev — eval-svc-06-F4)', () => {
    delete process.env.REDIS_TLS;
    const cfg = buildBullRootConfig(fakeConfig({}));
    expect('tls' in cfg.connection).toBe(false);
  });

  it('enables tls when REDIS_TLS=true (eval-svc-06-F4)', () => {
    process.env.REDIS_TLS = 'true';
    const cfg = buildBullRootConfig(fakeConfig({}));
    expect((cfg.connection as { tls?: unknown }).tls).toEqual({});
  });
});

describe('CELL_JOB_DEFAULTS retention (H2)', () => {
  it('reaps completed jobs after 1h (capped at 1000) and failed jobs after 24h', () => {
    expect(CELL_JOB_DEFAULTS.removeOnComplete).toEqual({
      age: 3600,
      count: 1000,
    });
    expect(CELL_JOB_DEFAULTS.removeOnFail).toEqual({ age: 86400 });
  });

  it('leaves the start of the workers to the StartupReconciler (eval-svc-005-01)', () => {
    const imports = Reflect.getMetadata(
      MODULE_METADATA.IMPORTS,
      EvalQueueModule,
    ) as DynamicModule[];
    expect(imports.flatMap((module) => module.providers ?? [])).toContainEqual({
      provide: BULL_EXTRA_OPTIONS_TOKEN,
      useValue: { manualRegistration: true },
    });
  });
});
