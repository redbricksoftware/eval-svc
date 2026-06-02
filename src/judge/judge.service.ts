import { Injectable } from '@nestjs/common';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { apiKeyForProvider } from '@kineticflux/shared-dto/eval/eval-settings.dto';
import { DriverRegistry } from '../llmMcpClient/drivers/index.js';
import { DriverError } from '../llmMcpClient/errors.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import {
  DEFAULT_JUDGE_PROMPT,
  VERDICT_TOOL,
  renderJudgePrompt,
} from './default-judge-prompt.js';

export interface JudgeRequest {
  expected: unknown;
  actual: unknown;
  capturedToolName: string;
  judgePromptOverride?: string;
  judgeModelOverride?: string;
}

export interface JudgeVerdict {
  equivalent: boolean;
  reasoning: string;
}

const JUDGE_TIMEOUT_MS = 30_000;

// H10: the judge must be reproducible. temperature 0 + a fixed seed (honored
// by the providers that support it — OpenAI Responses has no seed, Anthropic
// ignores it) make verdicts deterministic for a given model.
const JUDGE_TEMPERATURE = 0;
const JUDGE_SEED = 1;

@Injectable()
export class JudgeService {
  constructor(
    private readonly registry: DriverRegistry,
    private readonly settings: EvalSettingsService,
  ) {}

  async judge(req: JudgeRequest): Promise<JudgeVerdict> {
    const resolved = await this.settings.getResolved();
    const provider = resolved.judgeModelProvider;
    const driver = this.registry.get(provider);
    const modelId = req.judgeModelOverride ?? resolved.judgeModelId;
    const apiKey = apiKeyForProvider(resolved, provider) ?? undefined;
    const baseUrl =
      provider === EvalProviderENUM.OLLAMA
        ? (resolved.ollamaBaseUrl ?? 'http://localhost:11434')
        : undefined;
    const userPrompt = renderJudgePrompt(
      req.judgePromptOverride ?? DEFAULT_JUDGE_PROMPT,
      {
        toolName: req.capturedToolName,
        expected: req.expected,
        actual: req.actual,
      },
    );

    try {
      const result = await driver.invoke({
        systemPrompt:
          'You are an evaluation judge. Always call record_verdict with your decision.',
        userPrompt,
        tools: [VERDICT_TOOL],
        modelId,
        timeoutMs: JUDGE_TIMEOUT_MS,
        forceToolUse: 'ANY',
        abortSignal: new AbortController().signal,
        apiKey,
        baseUrl,
        temperature: JUDGE_TEMPERATURE,
        seed: JUDGE_SEED,
      });
      const call = result.toolCalls[0];
      if (!call || call.name !== 'record_verdict') {
        return {
          equivalent: false,
          reasoning: 'judge did not call record_verdict',
        };
      }
      const args = call.args as { equivalent?: boolean; reasoning?: string };
      return {
        equivalent: Boolean(args.equivalent),
        reasoning: typeof args.reasoning === 'string' ? args.reasoning : '',
      };
    } catch (e) {
      const code = e instanceof DriverError ? e.code : 'UNKNOWN';
      return {
        equivalent: false,
        reasoning: `JUDGE_UNAVAILABLE (${code}): ${(e as Error).message}`,
      };
    }
  }
}
