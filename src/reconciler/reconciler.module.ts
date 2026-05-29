import { Module } from '@nestjs/common';
import { StartupReconciler } from './startup-reconciler.service.js';

@Module({
  providers: [StartupReconciler],
})
export class ReconcilerModule {}
