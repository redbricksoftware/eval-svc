import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RunEntity } from './entities/run.entity.js';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity.js';
import { RunsService } from './runs.service.js';
import { RunsController } from './runs.controller.js';
import { TestCaseRunsController } from './test-case-runs.controller.js';
import { RunCellsModule } from '../run-cells/run-cells.module.js';
import { TestCasesModule } from '../test-cases/test-cases.module.js';
import { SseEventBus } from '../sse/sse-event-bus.js';
import { CostCalculatorModule } from '../costCalculator/cost-calculator.module.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([RunEntity, RunCellEntity]),
    // forwardRef breaks the RunsModule ↔ RunCellsModule circular dependency.
    // RunCellsService now depends on RunsService (resetForRerun).
    forwardRef(() => RunCellsModule),
    TestCasesModule,
    CostCalculatorModule,
  ],
  controllers: [RunsController, TestCaseRunsController],
  providers: [RunsService, SseEventBus],
  exports: [RunsService, SseEventBus],
})
export class RunsModule {}
