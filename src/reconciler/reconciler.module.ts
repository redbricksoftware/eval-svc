import { Module } from '@nestjs/common';
import { StartupReconciler } from './startup-reconciler.service.js';
import { PeriodicReconciler } from './periodic-reconciler.service.js';
import { RunCompletedNotifier } from './run-completed-notifier.service.js';
import { RunsModule } from '../runs/runs.module.js';

@Module({
  // RunsModule exports RunsService (the shared finalize source of truth) and
  // SseEventBus (RunCompletedNotifier's RUN_COMPLETED emit). EvalCellQueueService
  // and the EVAL_RUN_FINALIZE_QUEUE BullMQ queue (PeriodicReconciler's lease
  // connection) are injected from the @Global EvalQueueModule, and DataSource
  // from TypeOrmModule.forRoot.
  imports: [RunsModule],
  providers: [StartupReconciler, PeriodicReconciler, RunCompletedNotifier],
})
export class ReconcilerModule {}
