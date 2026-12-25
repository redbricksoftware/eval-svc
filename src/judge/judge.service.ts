import { Injectable, Logger } from '@nestjs/common';
import { AiModelError, AiOutputError, AiService } from '@nestjs/ai';
import { RetryPolicy, isClientError } from '@nestjs/resilience';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { APICallError } from 'ai';
import { z } from 'zod';
import { apiKeyForProvider } from '../dto/eval-settings.dto.js';
import type { CostCalcInput } from '../costCalculator/cost-calculator.interface.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import { ProviderRateLimiter } from '../rateLimiter/provider-rate-limiter.js';
import {
  DEFAULT_JUDGE_PROMPT,
  renderJudgePrompt,
} from './default-judge-prompt.js';
import { omitsSamplingParams } from '../llmMcpClient/drivers/sampling-params-policy.js';
import { JudgeModelFactory } from './judge-model.factory.js';

export interface JudgeRequest {
  expected: unknown;
  actual: unknown;
  capturedToolName: string;
  judgePromptOverride?: string;
  /** Who judges, if not the judge of the settings. */
  judge?: { provider: EvalProviderENUM; modelId: string };
}

export interface JudgeVerdict {
  equivalent: boolean;
  reasoning: string;
  /**
   * L11: structured discriminator set when the judge could not produce a real
   * verdict (provider error, timeout, or malformed verdict args).
   */
  unavailable?: boolean;
  /** What the call used, so that its price is known; none if it failed. */
  usage?: CostCalcInput;
}

// L10: strictly typed structured output schema. A stringy `"false"` is NOT a
// boolean, so `z.boolean()` rejects it (never coerced to truthy).
export const RecordVerdictArgsSchema = z.object({
  equivalent: z.boolean(),
  reasoning: z.string(),
});

const JUDGE_TIMEOUT_MS = 30_000;
const JUDGE_TEMPERATURE = 0;
const JUDGE_SEED = 1;
const JUDGE_SYSTEM_INSTRUCTIONS =
  'You are an evaluation judge. Return a structured JSON object with boolean `equivalent` and string `reasoning`.';

function isRetryableJudgeError(error: unknown): boolean {
  if (error instanceof AiOutputError) return false;
  if (error instanceof AiModelError) {
    return error.attempts.some((a) => isRetryableJudgeError(a.error));
  }
  if (APICallError.isInstance(error)) {
    return (
      error.isRetryable ||
      error.statusCode === 408 ||
      error.statusCode === 409 ||
      error.statusCode === 429 ||
      (typeof error.statusCode === 'number' && error.statusCode >= 500)
    );
  }
  if (error instanceof Error) {
    const name = error.name;
    if (name === 'TimeoutError' || name === 'ResilienceTimeoutError') {
      return true;
    }
  }
  return !isClientError(error);
}

function resolveErrorCode(error: unknown): string {
  const cause =
    error instanceof AiModelError
      ? (error.attempts.at(-1)?.error ?? error)
      : error;
  if (error instanceof AiOutputError) return 'MALFORMED_VERDICT';
  if (APICallError.isInstance(cause)) {
    if (cause.statusCode === 401 || cause.statusCode === 403) {
      return 'PROVIDER_AUTH_FAIL';
    }
    if (cause.statusCode === 429) return 'PROVIDER_RATE_LIMIT';
    if (typeof cause.statusCode === 'number' && cause.statusCode >= 500) {
      return 'PROVIDER_5XX';
    }
    return `PROVIDER_HTTP_${cause.statusCode ?? 'ERR'}`;
  }
  if (cause instanceof Error && cause.name.includes('Timeout')) {
    return 'PROVIDER_TIMEOUT';
  }
  return 'UNKNOWN';
}

function parseFallbackJudgeFromEnv(): {
  provider: EvalProviderENUM;
  modelId: string;
} | null {
  const rawProvider = process.env.EVAL_JUDGE_FALLBACK_PROVIDER?.trim();
  const modelId = process.env.EVAL_JUDGE_FALLBACK_MODEL?.trim();
  if (!rawProvider || !modelId) return null;
  if (
    Object.values(EvalProviderENUM).includes(rawProvider as EvalProviderENUM)
  ) {
    return { provider: rawProvider as EvalProviderENUM, modelId };
  }
  return null;
}

@Injectable()
export class JudgeService {
  private readonly logger = new Logger(JudgeService.name);
  private readonly retryPolicy = new RetryPolicy({
    name: 'eval-judge-retry',
    attempts: 3,
    backoff: (attempt) => (attempt === 1 ? 1_000 : 2_000),
    retryIf: (err) => isRetryableJudgeError(err),
  });

  constructor(
    private readonly ai: AiService,
    private readonly modelFactory: JudgeModelFactory,
    private readonly settings: EvalSettingsService,
    private readonly rateLimiter: ProviderRateLimiter,
  ) {}

  async judge(req: JudgeRequest): Promise<JudgeVerdict> {
    // EVALSVC-XUX-003: `resolved` carries decrypted provider API keys — never log it raw.
    const resolved = await this.settings.getResolved();
    const primary = req.judge ?? {
      provider: resolved.judgeModelProvider,
      modelId: resolved.judgeModelId,
    };

    // evaluatorser-1-1: blank override falls back to DEFAULT_JUDGE_PROMPT.
    const promptOverride = req.judgePromptOverride?.trim()
      ? req.judgePromptOverride
      : undefined;
    const userPrompt = renderJudgePrompt(
      promptOverride ?? DEFAULT_JUDGE_PROMPT,
      {
        toolName: req.capturedToolName,
        expected: req.expected,
        actual: req.actual,
      },
    );

    try {
      return await this.invokeWithRetry(
        primary.provider,
        primary.modelId,
        userPrompt,
        apiKeyForProvider(resolved, primary.provider) ?? undefined,
        primary.provider === EvalProviderENUM.OLLAMA
          ? (resolved.ollamaBaseUrl ?? 'http://localhost:11434')
          : undefined,
      );
    } catch (primaryErr) {
      const fallback = parseFallbackJudgeFromEnv();
      const canFallback =
        fallback !== null &&
        !(primaryErr instanceof AiOutputError) &&
        (fallback.provider !== primary.provider ||
          fallback.modelId !== primary.modelId);

      if (canFallback) {
        this.logger.warn(
          `Primary judge (${primary.provider}/${primary.modelId}) failed; attempting fallback judge (${fallback.provider}/${fallback.modelId}).`,
        );
        try {
          await this.rateLimiter.acquire(fallback.provider);
          return await this.invokeOnce(
            fallback.provider,
            fallback.modelId,
            userPrompt,
            apiKeyForProvider(resolved, fallback.provider) ?? undefined,
            fallback.provider === EvalProviderENUM.OLLAMA
              ? (resolved.ollamaBaseUrl ?? 'http://localhost:11434')
              : undefined,
          );
        } catch (fallbackErr) {
          return this.toUnavailable(fallbackErr);
        }
      }

      return this.toUnavailable(primaryErr);
    }
  }

  private invokeWithRetry(
    provider: EvalProviderENUM,
    modelId: string,
    userPrompt: string,
    apiKey?: string,
    ollamaBaseUrl?: string,
  ): Promise<JudgeVerdict> {
    return this.retryPolicy.execute(async () => {
      // EVALSVC-PERF-001: acquire per attempt so retries stay within the rate limit.
      await this.rateLimiter.acquire(provider);
      return this.invokeOnce(
        provider,
        modelId,
        userPrompt,
        apiKey,
        ollamaBaseUrl,
      );
    });
  }

  private async invokeOnce(
    provider: EvalProviderENUM,
    modelId: string,
    userPrompt: string,
    apiKey?: string,
    ollamaBaseUrl?: string,
  ): Promise<JudgeVerdict> {
    const model = this.modelFactory.build({
      provider,
      modelId,
      apiKey,
      ollamaBaseUrl,
    });
    const omitSampling = omitsSamplingParams(provider, modelId);
    const supportsSeed =
      provider === EvalProviderENUM.GEMINI ||
      provider === EvalProviderENUM.OLLAMA;
    const result = await this.ai.generateObject({
      label: 'eval-judge',
      model,
      schema: RecordVerdictArgsSchema,
      schemaName: 'record_verdict',
      schemaDescription: 'Structured equivalence verdict for an eval cell',
      instructions: JUDGE_SYSTEM_INSTRUCTIONS,
      prompt: userPrompt,
      ...(omitSampling ? {} : { temperature: JUDGE_TEMPERATURE }),
      ...(supportsSeed ? { seed: JUDGE_SEED } : {}),
      timeout: JUDGE_TIMEOUT_MS,
      retry: false,
    });

    const usage: CostCalcInput = {
      provider,
      modelId,
      tokens: {
        in: result.usage.inputTokens,
        out: result.usage.outputTokens,
      },
    };
    return {
      equivalent: result.object.equivalent,
      reasoning: result.object.reasoning,
      usage,
    };
  }

  private toUnavailable(error: unknown): JudgeVerdict {
    const code = resolveErrorCode(error);
    const message = error instanceof Error ? error.message : String(error);
    return {
      equivalent: false,
      unavailable: true,
      reasoning: `JUDGE_UNAVAILABLE (${code}): ${message}`,
    };
  }
}
