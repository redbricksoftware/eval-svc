import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { DriverRegistry, defaultDriverRegistry } from '../llmMcpClient/drivers';
import { JudgeService, JudgeConfig } from './judge.service';

export const DRIVER_REGISTRY_TOKEN = Symbol('DRIVER_REGISTRY');
export const JUDGE_CONFIG_TOKEN = Symbol('JUDGE_CONFIG');

@Module({
  providers: [
    {
      provide: DRIVER_REGISTRY_TOKEN,
      useFactory: () => defaultDriverRegistry(),
    },
    {
      provide: JUDGE_CONFIG_TOKEN,
      inject: [ConfigService],
      useFactory: (cfg: ConfigService): JudgeConfig => {
        const provider = (cfg.get<string>('JUDGE_MODEL_PROVIDER') ??
          'ANTHROPIC') as EvalProviderENUM;
        const modelId =
          cfg.get<string>('JUDGE_MODEL_ID') ?? 'claude-sonnet-4-6';
        return {
          provider,
          modelId,
          apiKey: apiKeyForJudge(provider, cfg),
          baseUrl:
            provider === EvalProviderENUM.OLLAMA
              ? (cfg.get<string>('OLLAMA_BASE_URL') ?? 'http://localhost:11434')
              : undefined,
        };
      },
    },
    {
      provide: JudgeService,
      inject: [DRIVER_REGISTRY_TOKEN, JUDGE_CONFIG_TOKEN],
      useFactory: (registry: DriverRegistry, cfg: JudgeConfig) =>
        new JudgeService(registry, cfg),
    },
  ],
  exports: [JudgeService, DRIVER_REGISTRY_TOKEN, JUDGE_CONFIG_TOKEN],
})
export class JudgeModule {}

function apiKeyForJudge(
  provider: EvalProviderENUM,
  cfg: ConfigService,
): string | undefined {
  switch (provider) {
    case EvalProviderENUM.ANTHROPIC:
      return cfg.get<string>('ANTHROPIC_API_KEY');
    case EvalProviderENUM.OPENAI:
      return cfg.get<string>('OPENAI_API_KEY');
    case EvalProviderENUM.GEMINI:
      return cfg.get<string>('GEMINI_API_KEY');
    case EvalProviderENUM.OLLAMA:
      return undefined;
  }
}
