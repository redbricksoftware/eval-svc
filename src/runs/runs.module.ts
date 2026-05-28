import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RunEntity } from './entities/run.entity';
import { RunCellEntity } from '../run-cells/entities/run-cell.entity';
import { RunsService } from './runs.service';
import { RunsController } from './runs.controller';
import { TestCaseRunsController } from './test-case-runs.controller';
import { RunCellsModule } from '../run-cells/run-cells.module';
import { TestCasesModule } from '../test-cases/test-cases.module';
import { SseEventBus } from '../sse/sse-event-bus';
import { CostCalculatorModule } from '../costCalculator/cost-calculator.module';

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
