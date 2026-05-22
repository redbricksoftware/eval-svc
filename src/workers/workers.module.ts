import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity';
import { RunEntity } from '../runs/entities/run.entity';
import { EvaluatorModule } from '../evaluator/evaluator.module';
import { CostCalculatorModule } from '../costCalculator/cost-calculator.module';
import { JudgeModule, DRIVER_REGISTRY_TOKEN } from '../judge/judge.module';
import { RunsModule } from '../runs/runs.module';
import { DriverRegistry } from '../llmMcpClient/drivers';
import {
  EvalCellQueueService,
  EVAL_RUN_FINALIZE_QUEUE,
  EVAL_CELL_QUEUE_ANTHROPIC,
  EVAL_CELL_QUEUE_OPENAI,
  EVAL_CELL_QUEUE_GEMINI,
  EVAL_CELL_QUEUE_OLLAMA,
} from './eval-cell-queue.service';
import {
  EvalCellAnthropicWorker,
  EvalCellOpenAIWorker,
  EvalCellGeminiWorker,
  EvalCellOllamaWorker,
} from './eval-cell.worker';
import { EvalRunFinalizeWorker } from './eval-run-finalize.worker';

// Per-provider rate limits (spec §10).
// Anthropic: 50 req/min, OpenAI: 50 req/min, Gemini: 60 req/min, Ollama: unlimited.
const CELL_JOB_DEFAULTS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 1000 },
};

@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (cfg: ConfigService) => ({
        connection: {
          host: cfg.get<string>('REDIS_HOST') ?? 'localhost',
          port: Number(cfg.get<string>('REDIS_PORT') ?? 6379),
          password: cfg.get<string>('REDIS_PASSWORD'),
        },
      }),
    }),
    // Per-provider sub-queues (spec §10). Rate limiters are applied on the
    // worker side (NestWorkerOptions.limiter) via the @Processor decorator —
    // BullMQ v5 OSS moved limiter from QueueOptions to WorkerOptions.
    BullModule.registerQueue(
      {
        name: EVAL_CELL_QUEUE_ANTHROPIC,
        defaultJobOptions: CELL_JOB_DEFAULTS,
      },
      {
        name: EVAL_CELL_QUEUE_OPENAI,
        defaultJobOptions: CELL_JOB_DEFAULTS,
      },
      {
        name: EVAL_CELL_QUEUE_GEMINI,
        defaultJobOptions: CELL_JOB_DEFAULTS,
      },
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
    TypeOrmModule.forFeature([RunCellEntity, RunEntity]),
    EvaluatorModule,
    CostCalculatorModule,
    JudgeModule,
    RunsModule,
  ],
  providers: [
    EvalCellQueueService,
    EvalCellAnthropicWorker,
    EvalCellOpenAIWorker,
    EvalCellGeminiWorker,
    EvalCellOllamaWorker,
    EvalRunFinalizeWorker,
    {
      provide: DriverRegistry,
      inject: [DRIVER_REGISTRY_TOKEN],
      useFactory: (r: DriverRegistry) => r,
    },
  ],
  exports: [EvalCellQueueService],
})
export class WorkersModule {}
