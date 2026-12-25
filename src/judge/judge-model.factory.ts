import {
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import type { LanguageModel } from 'ai';
import { JUDGE_TEST_MODEL_OVERRIDE } from '../ai/ai.constants.js';
import { fetchOllamaPinned } from '../llmMcpClient/ollama-ssrf.guard.js';

export type ConcreteLanguageModel = Exclude<LanguageModel, string>;

export interface BuildJudgeModelInput {
  provider: EvalProviderENUM;
  modelId: string;
  apiKey?: string;
  ollamaBaseUrl?: string;
}

const ollamaPinnedFetch: typeof fetch = (
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> => {
  const rawUrl =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const parsed = new URL(rawUrl);
  return fetchOllamaPinned(
    parsed.origin,
    `${parsed.pathname}${parsed.search}`,
    init,
  );
};

/**
 * Dynamically builds Vercel AI SDK `LanguageModel` instances for the judge
 * and read-only Eval Copilot directly from `EvalSettingsService.getResolved()`.
 *
 * Strictly separate from the 4 live model-under-test drivers in
 * `src/llmMcpClient/drivers/*`, which remain untouched.
 */
@Injectable()
export class JudgeModelFactory {
  constructor(
    @Optional()
    @Inject(JUDGE_TEST_MODEL_OVERRIDE)
    private readonly testModelOverride?: ConcreteLanguageModel,
  ) {}

  build(input: BuildJudgeModelInput): ConcreteLanguageModel {
    if (this.testModelOverride) {
      return this.testModelOverride;
    }

    switch (input.provider) {
      case EvalProviderENUM.ANTHROPIC:
        if (!input.apiKey) {
          throw new ServiceUnavailableException(
            'Anthropic API key is not configured for judge/copilot.',
          );
        }
        return createAnthropic({ apiKey: input.apiKey })(input.modelId);

      case EvalProviderENUM.OPENAI:
        if (!input.apiKey) {
          throw new ServiceUnavailableException(
            'OpenAI API key is not configured for judge/copilot.',
          );
        }
        return createOpenAI({ apiKey: input.apiKey })(input.modelId);

      case EvalProviderENUM.GEMINI:
        if (!input.apiKey) {
          throw new ServiceUnavailableException(
            'Gemini API key is not configured for judge/copilot.',
          );
        }
        return createGoogleGenerativeAI({ apiKey: input.apiKey })(
          input.modelId,
        );

      case EvalProviderENUM.OLLAMA: {
        const base = (input.ollamaBaseUrl ?? 'http://localhost:11434').replace(
          /\/+$/,
          '',
        );
        return createOpenAICompatible({
          name: 'ollama',
          baseURL: `${base}/v1`,
          apiKey: 'ollama',
          fetch: ollamaPinnedFetch,
        })(input.modelId);
      }

      default:
        throw new ServiceUnavailableException(
          `Unsupported judge provider: ${String(input.provider)}`,
        );
    }
  }
}
