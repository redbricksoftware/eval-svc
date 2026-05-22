import { Module } from '@nestjs/common';
import { DriverRegistry, defaultDriverRegistry } from '../llmMcpClient/drivers';
import { JudgeService } from './judge.service';
import { EvalSettingsService } from '../settings/eval-settings.service';

export const DRIVER_REGISTRY_TOKEN = Symbol('DRIVER_REGISTRY');

@Module({
  providers: [
    {
      provide: DRIVER_REGISTRY_TOKEN,
      useFactory: () => defaultDriverRegistry(),
    },
    {
      provide: JudgeService,
      inject: [DRIVER_REGISTRY_TOKEN, EvalSettingsService],
      useFactory: (registry: DriverRegistry, settings: EvalSettingsService) =>
        new JudgeService(registry, settings),
    },
  ],
  exports: [JudgeService, DRIVER_REGISTRY_TOKEN],
})
export class JudgeModule {}
