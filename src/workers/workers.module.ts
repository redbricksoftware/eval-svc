import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity.js';
import { RunEntity } from '../runs/entities/run.entity.js';
import { EvalAttachmentEntity } from '../attachments/entities/eval-attachment.entity.js';
import { EvaluatorModule } from '../evaluator/evaluator.module.js';
import { CostCalculatorModule } from '../costCalculator/cost-calculator.module.js';
import { JudgeModule, DRIVER_REGISTRY_TOKEN } from '../judge/judge.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { DriverRegistry } from '../llmMcpClient/drivers/index.js';
import { EvalQueueModule } from './eval-queue.module.js';
import { ProviderRateLimiterModule } from '../rateLimiter/provider-rate-limiter.module.js';
import {
  EvalCellAnthropicWorker,
  EvalCellOpenAIWorker,
  EvalCellGeminiWorker,
  EvalCellOllamaWorker,
} from './eval-cell.worker.js';
import { EvalRunFinalizeWorker } from './eval-run-finalize.worker.js';

// e2e must not boot real BullMQ worker processors: they open Redis connections,
// can execute dangling jobs against the just-rebuilt test DB, and leak handles.
// Set EVAL_DISABLE_WORKERS=true (test/e2e-setup.ts does) to register no
// processors. The DriverRegistry provider stays available for any consumer.
const WORKERS_DISABLED = process.env.EVAL_DISABLE_WORKERS === 'true';

const WORKER_PROCESSORS = [
  EvalCellAnthropicWorker,
  EvalCellOpenAIWorker,
  EvalCellGeminiWorker,
  EvalCellOllamaWorker,
  EvalRunFinalizeWorker,
];

@Module({
  imports: [
    // EvalQueueModule is @Global — registers BullMQ connection + all queues
    // and provides EvalCellQueueService as a global provider. WorkersModule
    // consumes it here so the worker processors can reference the queues.
    EvalQueueModule,
    // @Global — same singleton JudgeModule's JudgeService consumes, so the
    // model-under-test and judge call sites share one budget (EVALSVC-PERF-001).
    ProviderRateLimiterModule,
    TypeOrmModule.forFeature([RunCellEntity, RunEntity, EvalAttachmentEntity]),
    EvaluatorModule,
    CostCalculatorModule,
    JudgeModule,
    RunsModule,
  ],
  providers: [
    ...(WORKERS_DISABLED ? [] : WORKER_PROCESSORS),
    {
      provide: DriverRegistry,
      inject: [DRIVER_REGISTRY_TOKEN],
      useFactory: (r: DriverRegistry) => r,
    },
  ],
})
export class WorkersModule {}
