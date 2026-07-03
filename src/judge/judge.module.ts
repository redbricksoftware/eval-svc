import { Module } from '@nestjs/common';
import {
  DriverRegistry,
  defaultDriverRegistry,
} from '../llmMcpClient/drivers/index.js';
import { JudgeService } from './judge.service.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import { ProviderRateLimiter } from '../rateLimiter/provider-rate-limiter.js';
import { ProviderRateLimiterModule } from '../rateLimiter/provider-rate-limiter.module.js';

export const DRIVER_REGISTRY_TOKEN = Symbol('DRIVER_REGISTRY');

@Module({
  imports: [ProviderRateLimiterModule],
  providers: [
    {
      provide: DRIVER_REGISTRY_TOKEN,
      useFactory: () => defaultDriverRegistry(),
    },
    {
      provide: JudgeService,
      inject: [DRIVER_REGISTRY_TOKEN, EvalSettingsService, ProviderRateLimiter],
      useFactory: (
        registry: DriverRegistry,
        settings: EvalSettingsService,
        rateLimiter: ProviderRateLimiter,
      ) => new JudgeService(registry, settings, rateLimiter),
    },
  ],
  exports: [JudgeService, DRIVER_REGISTRY_TOKEN],
})
export class JudgeModule {}
