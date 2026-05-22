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
import { LocalCostCalculator } from '../costCalculator/local-cost-calculator';
import { EvalCellQueueService, EVAL_CELL_QUEUE, EVAL_RUN_FINALIZE_QUEUE } from './eval-cell-queue.service';
import { EvalCellWorker } from './eval-cell.worker';
import { EvalRunFinalizeWorker } from './eval-run-finalize.worker';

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
    BullModule.registerQueue(
      {
        name: EVAL_CELL_QUEUE,
        limiter: undefined, // per-provider limiting handled inside worker logic
        defaultJobOptions: {
          attempts: 3,
          backoff: { type: 'exponential', delay: 1000 },
        },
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
    EvalCellWorker,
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
