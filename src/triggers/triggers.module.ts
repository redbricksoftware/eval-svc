import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { TestCaseEntity } from '../test-cases/entities/test-case.entity.js';
import { TestCasesModule } from '../test-cases/test-cases.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { ScheduledEvalService } from './scheduled-eval.service.js';
import { WebhookTriggerController } from './webhook-trigger.controller.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([TestCaseEntity]),
    TestCasesModule,
    RunsModule,
  ],
  controllers: [WebhookTriggerController],
  providers: [ScheduledEvalService],
})
export class TriggersModule {}
