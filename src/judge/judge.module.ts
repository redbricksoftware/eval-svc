import { Module } from '@nestjs/common';
import { defaultDriverRegistry } from '../llmMcpClient/drivers/index.js';
import { ProviderRateLimiterModule } from '../rateLimiter/provider-rate-limiter.module.js';
import { JudgeModelFactory } from './judge-model.factory.js';
import { JudgeService } from './judge.service.js';

export const DRIVER_REGISTRY_TOKEN = Symbol('DRIVER_REGISTRY');

@Module({
  imports: [ProviderRateLimiterModule],
  providers: [
    // Kept exported for existing live model-under-test consumers (WorkersModule).
    {
      provide: DRIVER_REGISTRY_TOKEN,
      useFactory: () => defaultDriverRegistry(),
    },
    JudgeModelFactory,
    JudgeService,
  ],
  exports: [JudgeService, JudgeModelFactory, DRIVER_REGISTRY_TOKEN],
})
export class JudgeModule {}
