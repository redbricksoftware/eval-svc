import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { TypeOrmModule } from '@nestjs/typeorm';
import { evalDataSource } from './data-source.js';
import { HealthModule } from './health/health.module.js';
import { McpServerModule } from './llmMcpClient/mcpServer/mcp-server.module.js';
import { TestCasesModule } from './test-cases/test-cases.module.js';
import { RunsModule } from './runs/runs.module.js';
import { EvaluatorModule } from './evaluator/evaluator.module.js';
import { CatalogModule } from './catalog/catalog.module.js';
import { JudgeModule } from './judge/judge.module.js';
import { EvalQueueModule } from './workers/eval-queue.module.js';
import { WorkersModule } from './workers/workers.module.js';
import { ReconcilerModule } from './reconciler/reconciler.module.js';
import { TestCaseEntity } from './test-cases/entities/test-case.entity.js';
import { RunEntity } from './runs/entities/run.entity.js';
import { RunCellEntity } from './run-cells/entities/run-cell.entity.js';
import { EvalSettingsEntity } from './settings/entities/eval-settings.entity.js';
import { EvalSettingsModule } from './settings/eval-settings.module.js';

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
