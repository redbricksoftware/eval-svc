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

const CELL_JOB_DEFAULTS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 1000 },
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
  return {
    prefix: process.env.BULL_PREFIX ?? 'eval-svc',
    connection: {
      host: cfg.get<string>('REDIS_HOST') ?? 'localhost',
      port: Number(cfg.get<string>('REDIS_PORT') ?? 6379),
      password: cfg.get<string>('REDIS_PASSWORD'),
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
        defaultJobOptions: { attempts: 1 },
      },
    ),
  ],
  providers: [EvalCellQueueService],
  exports: [EvalCellQueueService, BullModule],
})
export class EvalQueueModule {}
