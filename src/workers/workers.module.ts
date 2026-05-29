import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity.js';
import { RunEntity } from '../runs/entities/run.entity.js';
import { EvaluatorModule } from '../evaluator/evaluator.module.js';
import { CostCalculatorModule } from '../costCalculator/cost-calculator.module.js';
import { JudgeModule, DRIVER_REGISTRY_TOKEN } from '../judge/judge.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { DriverRegistry } from '../llmMcpClient/drivers/index.js';
import { EvalQueueModule } from './eval-queue.module.js';
import {
  EvalCellAnthropicWorker,
  EvalCellOpenAIWorker,
  EvalCellGeminiWorker,
  EvalCellOllamaWorker,
} from './eval-cell.worker.js';
import { EvalRunFinalizeWorker } from './eval-run-finalize.worker.js';

@Module({
  imports: [
    // EvalQueueModule is @Global — registers BullMQ connection + all queues
    // and provides EvalCellQueueService as a global provider. WorkersModule
    // consumes it here so the worker processors can reference the queues.
    EvalQueueModule,
    TypeOrmModule.forFeature([RunCellEntity, RunEntity]),
    EvaluatorModule,
    CostCalculatorModule,
    JudgeModule,
    RunsModule,
  ],
  providers: [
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
})
export class WorkersModule {}
