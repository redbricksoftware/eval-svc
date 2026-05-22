import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { TypeOrmModule } from '@nestjs/typeorm';
import { evalDataSource } from './data-source';
import { HealthModule } from './health/health.module';
import { McpServerModule } from './llmMcpClient/mcpServer/mcp-server.module';
import { TestCasesModule } from './test-cases/test-cases.module';
import { RunsModule } from './runs/runs.module';
import { EvaluatorModule } from './evaluator/evaluator.module';
import { CatalogModule } from './catalog/catalog.module';
import { JudgeModule } from './judge/judge.module';
import { WorkersModule } from './workers/workers.module';
import { TestCaseEntity } from './test-cases/entities/test-case.entity';
import { RunEntity } from './runs/entities/run.entity';
import { RunCellEntity } from './run-cells/entities/run-cell.entity';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    EventEmitterModule.forRoot(),
    TypeOrmModule.forRoot({
      ...evalDataSource.options,
      entities: [TestCaseEntity, RunEntity, RunCellEntity],
      autoLoadEntities: true,
    }),
    HealthModule,
    McpServerModule,
    TestCasesModule,
    RunsModule,
    JudgeModule,
    EvaluatorModule,
    CatalogModule,
    // WorkersModule must come after RunsModule and TestCasesModule — it imports
    // both and registers the BullMQ Redis connection + per-provider queues + all
    // cell/finalize workers. Without this import, queues are never bootstrapped
    // and EvalCellQueueService.enqueueCell is a silent no-op (cells stay PENDING).
    WorkersModule,
  ],
})
export class AppModule {}
