import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import {
  RedisContainer,
  type StartedRedisContainer,
} from '@testcontainers/redis';
import request from 'supertest';
import { ChaosTcpProxy } from './support/chaosProxy.js';
import {
  waitUntil,
  recordFatalEvents,
  type FatalRecorder,
} from './support/waitUntil.js';
import { CHAOS_DB_NAME, CHAOS_INTERNAL_TOKEN } from './support/chaosEnv.js';

/**
 * RES-X-7 scenario — **Redis goes away and comes back while eval-svc is up**
 * (RES-EVAL-1 + RES-EVAL-2).
 *
 * The bug this stands guard over was the worst failure mode in the whole
 * service: eval-svc opens 10 INDEPENDENT ioredis connections (5 BullMQ Queues +
 * 5 Workers), and none of them had an `'error'` listener. BullMQ re-emits its
 * connection's `'error'` as its own, and Node's EventEmitter THROWS
 * synchronously when `'error'` has no listener — so any Redis blip killed the
 * entire process. Because `EvalQueueModule` is `@Global` and imported into
 * `AppModule`, that took down every unrelated route (test-case CRUD, catalog,
 * settings) with it, for a dependency only the eval-run path actually needs.
 *
 * RES-EVAL-1 attached sampled `'error'` listeners to all ten; RES-EVAL-2 added
 * Redis to `/readyz`. Both were pinned only against mocks. This spec pins them
 * against a real ioredis reconnect:
 *   1. the process SURVIVES the outage (asserted explicitly via a
 *      process-fatal-event recorder, not left to jest noticing a dead worker);
 *   2. unrelated, Redis-independent routes keep serving DURING the outage —
 *      the @Global blast radius is actually contained;
 *   3. `/readyz` flips 200 → 503 with the Redis-specific reason (and leaks no
 *      host/port), while `/healthz` stays 200;
 *   4. `/readyz` flips 503 → 200 once Redis returns, with no restart.
 *
 * Runs with EVAL_DISABLE_WORKERS=false (unlike the e2e tier) so all TEN
 * connections exist — the 5 Worker connections are half the blast radius.
 *
 * Fault injection: an in-process TCP chaos proxy sits between eval-svc and the
 * real Redis container; `down()` severs every live socket and refuses new
 * connects, the wire-level signature of the Redis process dying. It is used
 * instead of `docker stop`/`docker start` because testcontainers v12 exposes no
 * `start()` on a stopped container (so an outage WINDOW the test can assert
 * inside is not expressible), and because severing in-process is deterministic
 * rather than seconds of Docker latency. The container keeps running, so
 * REDIS_HOST/REDIS_PORT — resolved once at Nest bootstrap — stay valid across
 * the outage, exactly as a restarted Redis at a stable address would.
 *
 * Postgres is its own ephemeral container with the real migration chain run
 * against it. It NEVER touches the developer's `kineticflux_eval`: DB_NAME is
 * pinned to a chaos-only name in chaosEnv.ts and the port is asserted below.
 */
describe('CHAOS: Redis outage while eval-svc is up (RES-X-7 / RES-EVAL-1 + RES-EVAL-2)', () => {
  jest.setTimeout(300_000);

  let postgres: StartedPostgreSqlContainer;
  let redis: StartedRedisContainer;
  let proxy: ChaosTcpProxy;
  let app: INestApplication;
  let server: Server;
  let fatal: FatalRecorder;

  const readyz = (): request.Test => request(server).get('/readyz');
  const healthz = (): request.Test => request(server).get('/healthz');

  beforeAll(async () => {
    fatal = recordFatalEvents();

    [postgres, redis] = await Promise.all([
      new PostgreSqlContainer('postgres:18-alpine')
        .withDatabase(CHAOS_DB_NAME)
        .withUsername('chaos')
        .withPassword('chaos')
        .start(),
      new RedisContainer('redis:7-alpine').start(),
    ]);

    proxy = await ChaosTcpProxy.start(
      redis.getHost(),
      redis.getMappedPort(6379),
    );

    process.env.DB_HOST = postgres.getHost();
    process.env.DB_PORT = String(postgres.getPort());
    process.env.DB_USER = 'chaos';
    process.env.DB_PASSWORD = 'chaos';
    process.env.REDIS_HOST = '127.0.0.1';
    process.env.REDIS_PORT = String(proxy.port);
    delete process.env.REDIS_PASSWORD;

    // Lazy imports: data-source.ts resolves DB_* at MODULE-EVAL time, so it must
    // not be pulled in until the container's coordinates are in process.env.
    const { evalDataSource } = await import('../../src/data-source.js');
    const { AppModule } = await import('../../src/app.module.js');

    // Fail-closed guard: prove we are pointed at the ephemeral container and not
    // at the developer's Postgres before anything runs a migration.
    expect(evalDataSource.options.database).toBe(CHAOS_DB_NAME);
    expect((evalDataSource.options as { port?: number }).port).toBe(
      postgres.getPort(),
    );
    expect((evalDataSource.options as { port?: number }).port).not.toBe(5432);

    if (!evalDataSource.isInitialized) await evalDataSource.initialize();
    await evalDataSource.runMigrations();
    await evalDataSource.destroy();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
    await app.listen(0);
    server = app.getHttpServer() as Server;
    expect((server.address() as AddressInfo).port).toBeGreaterThan(0);
  });

  afterAll(async () => {
    try {
      // Restore Redis before shutdown: BullMQ's onModuleDestroy closes 10
      // connections, and a close issued into a dead socket can pend.
      await proxy?.up().catch(() => undefined);
      if (app)
        await Promise.race([
          app.close(),
          new Promise<void>((r) => setTimeout(r, 20_000)),
        ]);
    } finally {
      fatal?.dispose();
      await proxy?.close().catch(() => undefined);
      await Promise.allSettled([redis?.stop(), postgres?.stop()]);
    }
  });

  it('baseline: boots against real Postgres + Redis — /healthz 200 and /readyz 200', async () => {
    await healthz().expect(200);
    const res = await readyz().expect(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('Redis goes away: the process SURVIVES (RES-EVAL-1) — no uncaughtException from a listener-less BullMQ connection', async () => {
    await proxy.down();

    // Dwell long enough for every one of the 10 connections (5 Queues +
    // 5 Workers) to notice the drop and emit at least one 'error'. Pre-RES-EVAL-1
    // the FIRST of those killed the process.
    await new Promise<void>((r) => setTimeout(r, 3_000));

    expect(fatal.events).toEqual([]);
    // Still listening, still the same process.
    expect(server.listening).toBe(true);
  });

  it('blast radius is contained: a Redis-independent route still serves during the outage', async () => {
    // EvalQueueModule is @Global and imported into AppModule, so pre-RES-EVAL-1
    // a Redis blip took test-case CRUD down with it. This route touches only
    // Postgres.
    const res = await request(server)
      .get('/test-cases')
      .set('Authorization', `Bearer ${CHAOS_INTERNAL_TOKEN}`)
      .expect(200);
    expect(res.body).toBeDefined();
    await healthz().expect(200);
  });

  it('/readyz flips 200 → 503 with the Redis-specific reason, leaking no host/port (RES-EVAL-2)', async () => {
    await waitUntil(
      '/readyz to report 503 while Redis is down',
      async () => (await readyz()).status === 503,
      30_000,
      250,
    );

    const res = await readyz().expect(503);
    // Distinct per-dependency reason: DB is healthy, Redis is not (H17 — the
    // body must never carry the raw driver error, which embeds host:port).
    const payload = res.body as { message?: string };
    expect(payload.message).toBe('Redis not ready');
    const body = JSON.stringify(res.body);
    expect(body).not.toContain(String(proxy.port));
    expect(body).not.toContain('ECONNREFUSED');
  });

  it('/readyz flips 503 → 200 once Redis comes back — no restart (RES-EVAL-2)', async () => {
    await proxy.up();

    await waitUntil(
      '/readyz to recover to 200 after Redis returned',
      async () => (await readyz()).status === 200,
      90_000,
      250,
    );

    expect(server.listening).toBe(true);
    expect(fatal.events).toEqual([]);
  });
});
