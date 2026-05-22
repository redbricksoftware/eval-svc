import { Module } from '@nestjs/common';
import { StartupReconciler } from './startup-reconciler.service';

@Module({
  providers: [StartupReconciler],
})
export class ReconcilerModule {}
