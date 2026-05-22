import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity';
import { RunEntity } from '../runs/entities/run.entity';
import { EvaluatorModule } from '../evaluator/evaluator.module';
import { CostCalculatorModule } from '../costCalculator/cost-calculator.module';
import { JudgeModule, DRIVER_REGISTRY_TOKEN } from '../judge/judge.module';
import { RunsModule } from '../runs/runs.module';
import { DriverRegistry } from '../llmMcpClient/drivers';
import { EvalQueueModule } from './eval-queue.module';
import {
  EvalCellAnthropicWorker,
  EvalCellOpenAIWorker,
  EvalCellGeminiWorker,
  EvalCellOllamaWorker,
} from './eval-cell.worker';
import { EvalRunFinalizeWorker } from './eval-run-finalize.worker';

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
