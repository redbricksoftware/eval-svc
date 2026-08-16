import { Module } from '@nestjs/common';
import { StartupReconciler } from './startup-reconciler.service.js';
import { RunsModule } from '../runs/runs.module.js';

@Module({
  // RunsModule exports RunsService (the shared finalize source of truth) and
  // SseEventBus (the RUN_COMPLETED emit). EvalCellQueueService is injected from
  // the @Global EvalQueueModule, and DataSource from TypeOrmModule.forRoot.
  imports: [RunsModule],
  providers: [StartupReconciler],
})
export class ReconcilerModule {}
