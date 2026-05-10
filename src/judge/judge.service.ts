import { Injectable } from '@nestjs/common';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { DriverRegistry } from '../llmMcpClient/drivers';
import { DriverError } from '../llmMcpClient/errors';
import {
  DEFAULT_JUDGE_PROMPT,
  VERDICT_TOOL,
  renderJudgePrompt,
} from './default-judge-prompt';

export interface JudgeConfig {
  provider: EvalProviderENUM;
  modelId: string;
  apiKey: string | undefined;
  baseUrl?: string;
}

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

@Injectable()
export class JudgeService {
  constructor(
    private readonly registry: DriverRegistry,
    private readonly config: JudgeConfig,
  ) {}

  async judge(req: JudgeRequest): Promise<JudgeVerdict> {
    const driver = this.registry.get(this.config.provider);
    const modelId = req.judgeModelOverride ?? this.config.modelId;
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
        apiKey: this.config.apiKey,
        baseUrl: this.config.baseUrl,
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
