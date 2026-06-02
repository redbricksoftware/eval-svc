import { Module } from '@nestjs/common';
import { HealthController } from './health.controller.js';
import { PendingMigrationsCheck } from './pending-migrations.check.js';

@Module({
  controllers: [HealthController],
  providers: [PendingMigrationsCheck],
})
export class HealthModule {}
