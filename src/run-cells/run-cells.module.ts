import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RunCellEntity } from './entities/run-cell.entity.js';
import { RunCellsService } from './run-cells.service.js';
import { RunsModule } from '../runs/runs.module.js';
import { CostCalculatorModule } from '../costCalculator/cost-calculator.module.js';
import { TestCaseEntity } from '../test-cases/entities/test-case.entity.js';

// EvalCellQueueService is intentionally NOT listed as a provider here.
// It is provided by the @Global EvalQueueModule (src/workers/eval-queue.module.ts)
// which registers it once with the BullMQ queue injections wired up. The old
// duplicate provider here resolved to a broken instance (all @InjectQueue()
// params were undefined) that made enqueueCell a silent no-op.
@Module({
  imports: [
    TypeOrmModule.forFeature([RunCellEntity, TestCaseEntity]),
    // forwardRef breaks the RunsModule ↔ RunCellsModule circular dependency.
    // RunsModule imports RunCellsModule; RunCellsService needs RunsService for
    // resetForRerun(). NestJS resolves forwardRef pairs at bootstrap time.
    forwardRef(() => RunsModule),
    CostCalculatorModule,
  ],
  providers: [RunCellsService],
  exports: [RunCellsService],
})
export class RunCellsModule {}
