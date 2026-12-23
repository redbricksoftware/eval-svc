import { Global, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import {
  EvalCellQueueService,
  EVAL_RUN_FINALIZE_QUEUE,
  EVAL_CELL_QUEUE_ANTHROPIC,
  EVAL_CELL_QUEUE_OPENAI,
  EVAL_CELL_QUEUE_GEMINI,
  EVAL_CELL_QUEUE_OLLAMA,
} from './eval-cell-queue.service.js';
import { RedisHealthService } from './redis-health.service.js';

// H2: bound Redis growth. Without removeOnComplete/removeOnFail, BullMQ keeps
// every completed + failed job forever, so the queue's Redis sets grow
// unbounded over a long-lived process. Keep completed jobs for 1h (capped at
// 1000) for short-term debugging; keep failed jobs 24h so a failure can be
// inspected the next business day before it's reaped.
export const CELL_JOB_DEFAULTS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 1000 },
  removeOnComplete: { age: 3600, count: 1000 },
  removeOnFail: { age: 86400 },
};

/**
 * Builds the BullMQ root config. Extracted (and exported) from the inline
 * useFactory so it is unit-testable without spinning up Nest DI.
 *
 * `prefix` namespaces EVERY BullMQ Redis key under `<prefix>:` (e.g.
 * `eval-svc:bull:eval-cell-anthropic:...`). eval-svc shares one Redis instance
 * with svc/runner workers in dev (and likely prod); without a prefix, a
 * queue-name collision — the generic `eval-run-finalize` name is especially
 * risky — would let one service silently drain another's jobs. Override per
 * environment with BULL_PREFIX.
 */
export function buildBullRootConfig(cfg: ConfigService) {
  // eval-svc-06-F4: enable TLS for a managed/remote Redis (rediss://) via
  // REDIS_TLS=true so the REDIS_PASSWORD is not sent in cleartext. Off by default
  // (the dev localhost Redis is plaintext); ioredis treats an empty `tls: {}` as
  // "use TLS with default options".
  const useTls = (process.env.REDIS_TLS ?? '').toLowerCase() === 'true';
  return {
    prefix: process.env.BULL_PREFIX ?? 'eval-svc',
    connection: {
      host: cfg.get<string>('REDIS_HOST') ?? 'localhost',
      port: Number(cfg.get<string>('REDIS_PORT') ?? 6379),
      password: cfg.get<string>('REDIS_PASSWORD'),
      ...(useTls ? { tls: {} } : {}),
    },
  };
}

/**
 * Global queue module — single source of truth for EvalCellQueueService and
 * the BullMQ queue registrations. Marked @Global so RunsService and
 * RunCellsService can inject EvalCellQueueService without explicit imports,
 * which avoids the WorkersModule <-> RunsModule circular dependency.
 *
 * Bug that this fixes: RunCellsModule was also declaring EvalCellQueueService
 * as a provider without the BullMQ queue registrations, so NestJS DI resolved
 * RunsService's queueService to the broken instance (all @InjectQueue()
 * parameters resolved to undefined) — making enqueueCell a silent no-op and
 * stalling every run at PENDING.
 */
@Global()
@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: buildBullRootConfig,
      // StartupReconciler starts the workers, after it has recovered the rows of
      // the last process. By themselves they start in onModuleInit, before it,
      // and it would take the cells they work on for lost (eval-svc-005-01).
      extraOptions: { manualRegistration: true },
    }),
    // Per-provider sub-queues (spec §10). Rate limiters are applied on the
    // worker side (NestWorkerOptions.limiter) via the @Processor decorator —
    // BullMQ v5 OSS moved limiter from QueueOptions to WorkerOptions.
    BullModule.registerQueue(
      { name: EVAL_CELL_QUEUE_ANTHROPIC, defaultJobOptions: CELL_JOB_DEFAULTS },
      { name: EVAL_CELL_QUEUE_OPENAI, defaultJobOptions: CELL_JOB_DEFAULTS },
      { name: EVAL_CELL_QUEUE_GEMINI, defaultJobOptions: CELL_JOB_DEFAULTS },
      {
        // Ollama is a local service — no rate limit.
        name: EVAL_CELL_QUEUE_OLLAMA,
        defaultJobOptions: CELL_JOB_DEFAULTS,
      },
      {
        name: EVAL_RUN_FINALIZE_QUEUE,
        // H2: same retention policy as cell jobs so the finalize queue's Redis
        // sets don't grow unbounded.
        // eval-svc-06-F1: 3 attempts with exponential backoff so a transient DB
        // error self-heals within seconds rather than leaving the run stuck
        // RUNNING for up to 24h (the removeOnFail retention window that would
        // keep the deterministic jobId alive and block re-enqueueing).
        defaultJobOptions: {
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: { age: 3600, count: 1000 },
          removeOnFail: { age: 86400 },
        },
      },
    ),
  ],
  providers: [EvalCellQueueService, RedisHealthService],
  // RES-EVAL-2: RedisHealthService exported so HealthController (@Global
  // reach — EvalQueueModule is imported once into AppModule) can ping Redis
  // for /readyz without opening a dedicated connection.
  exports: [EvalCellQueueService, RedisHealthService, BullModule],
})
export class EvalQueueModule {}
