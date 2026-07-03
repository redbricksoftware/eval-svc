import { Global, Module } from '@nestjs/common';
import { ProviderRateLimiter } from './provider-rate-limiter.js';

/**
 * @Global so both WorkersModule (eval-cell.worker.ts) and JudgeModule
 * (judge.service.ts) resolve the SAME ProviderRateLimiter instance without
 * either needing to import the other — a shared budget only works if both
 * call sites consume from one singleton, not two independently-constructed
 * instances. Mirrors EvalQueueModule's @Global pattern.
 */
@Global()
@Module({
  providers: [ProviderRateLimiter],
  exports: [ProviderRateLimiter],
})
export class ProviderRateLimiterModule {}
