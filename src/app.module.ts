import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AiModule } from '@nestjs/ai';
import { createUnconfiguredSentinelModel } from './ai/ai.constants.js';
import { EvalAiModule } from './ai/eval-ai.module.js';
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
import { TriggersModule } from './triggers/triggers.module.js';
import { AttachmentsModule } from './attachments/attachments.module.js';
import { SuitesModule } from './suites/suites.module.js';
import { TestCaseEntity } from './test-cases/entities/test-case.entity.js';
import { RunEntity } from './runs/entities/run.entity.js';
import { RunCellEntity } from './run-cells/entities/run-cell.entity.js';
import { EvalSettingsEntity } from './settings/entities/eval-settings.entity.js';
import { EvalAttachmentEntity } from './attachments/entities/eval-attachment.entity.js';
import { EvalApiKeyEntity } from './mcp/entities/eval-api-key.entity.js';
import { EvalMcpModule } from './mcp/eval-mcp.module.js';
import { EvalSettingsModule } from './settings/eval-settings.module.js';
import { InternalGuard } from './guards/internal.guard.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    EventEmitterModule.forRoot(),
    AiModule.forRoot({
      isGlobal: true,
      models: { default: createUnconfiguredSentinelModel() },
      defaults: { timeout: '60s', maxSteps: 8 },
    }),
    TypeOrmModule.forRoot({
      ...evalDataSource.options,
      entities: [
        TestCaseEntity,
        RunEntity,
        RunCellEntity,
        EvalSettingsEntity,
        EvalAttachmentEntity,
        EvalApiKeyEntity,
      ],
      autoLoadEntities: true,
    }),
    HealthModule,
    McpServerModule,
    TestCasesModule,
    RunsModule,
    JudgeModule,
    EvaluatorModule,
    CatalogModule,
    EvalSettingsModule,
    EvalAiModule,
    // EvalQueueModule (@Global) must come before WorkersModule so the BullMQ
    // connection and queue registrations are available when WorkersModule and
    // its worker processors initialize. The @Global flag means RunsService and
    // RunCellsService receive the correctly wired EvalCellQueueService without
    // needing an explicit import in RunsModule or RunCellsModule.
    EvalQueueModule,
    WorkersModule,
    ReconcilerModule,
    TriggersModule,
    AttachmentsModule,
    SuitesModule,
    EvalMcpModule.register(),
  ],
  providers: [
    // EVALSVC-ARCH-003/TEST-003: InternalGuard was applied only via
    // app.useGlobalGuards(new InternalGuard()) inside src/main.ts's
    // bootstrap() — outside the Nest module graph. Every e2e test harness
    // builds AppModule directly via Test.createTestingModule() and never
    // calls bootstrap(), so the guard was never present in any test
    // composition; a regression in the guard's route-matching (or deleting
    // this line during a future refactor) would pass every e2e suite while
    // shipping every route unauthenticated. Registering it as an APP_GUARD
    // provider here means it's part of the module graph itself — every
    // composition of AppModule (production, e2e, a future alternate
    // entrypoint) inherits it by construction.
    { provide: APP_GUARD, useClass: InternalGuard },
  ],
})
export class AppModule {}
