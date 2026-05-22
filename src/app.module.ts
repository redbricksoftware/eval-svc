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
import { EvalQueueModule } from './workers/eval-queue.module';
import { WorkersModule } from './workers/workers.module';
import { ReconcilerModule } from './reconciler/reconciler.module';
import { TestCaseEntity } from './test-cases/entities/test-case.entity';
import { RunEntity } from './runs/entities/run.entity';
import { RunCellEntity } from './run-cells/entities/run-cell.entity';
import { EvalSettingsEntity } from './settings/entities/eval-settings.entity';
import { EvalSettingsModule } from './settings/eval-settings.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    EventEmitterModule.forRoot(),
    TypeOrmModule.forRoot({
      ...evalDataSource.options,
      entities: [TestCaseEntity, RunEntity, RunCellEntity, EvalSettingsEntity],
      autoLoadEntities: true,
    }),
    HealthModule,
    McpServerModule,
    TestCasesModule,
    RunsModule,
    JudgeModule,
    EvaluatorModule,
    CatalogModule,
    // EvalQueueModule (@Global) must come before WorkersModule so the BullMQ
    // connection and queue registrations are available when WorkersModule and
    // its worker processors initialize. The @Global flag means RunsService and
    // RunCellsService receive the correctly wired EvalCellQueueService without
    // needing an explicit import in RunsModule or RunCellsModule.
    EvalSettingsModule,
    EvalQueueModule,
    WorkersModule,
    ReconcilerModule,
  ],
})
export class AppModule {}
