import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { apiKeyForProvider } from '@kineticflux/shared-dto/eval/eval-settings.dto';
import { DriverRegistry } from '../llmMcpClient/drivers/index.js';
import { DriverError } from '../llmMcpClient/errors.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import { ProviderRateLimiter } from '../rateLimiter/provider-rate-limiter.js';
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
  /**
   * L11: structured discriminator set when the judge could not produce a real
   * verdict (driver error, no record_verdict call, or malformed verdict args).
   * Callers map this to the `JUDGE_UNAVAILABLE` error code instead of sniffing a
   * `reasoning` string prefix. `reasoning` stays human-readable for display.
   */
  unavailable?: boolean;
}

// L10: the judge's record_verdict args are model-supplied and must be strictly
// typed before use. A stringy `"false"` is NOT a boolean, so `z.boolean()`
// rejects it (the old `Boolean(args.equivalent)` coerced `"false"` to `true`,
// silently turning a fail into a pass). A parse failure is treated as
// JUDGE_UNAVAILABLE rather than a verdict.
const RecordVerdictArgsSchema = z.object({
  equivalent: z.boolean(),
  reasoning: z.string(),
});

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
    private readonly rateLimiter: ProviderRateLimiter,
  ) {}

  async judge(req: JudgeRequest): Promise<JudgeVerdict> {
    // EVALSVC-XUX-003: `resolved` carries decrypted provider API keys — never
    // log it (or a caught error's `cause`) raw; see the warning on
    // EvalSettingsService.getResolved().
    const resolved = await this.settings.getResolved();
    const provider = resolved.judgeModelProvider;
    const driver = this.registry.get(provider);
    const modelId = req.judgeModelOverride ?? resolved.judgeModelId;
    const apiKey = apiKeyForProvider(resolved, provider) ?? undefined;
    const baseUrl =
      provider === EvalProviderENUM.OLLAMA
        ? (resolved.ollamaBaseUrl ?? 'http://localhost:11434')
        : undefined;
    // evaluatorser-1-1: nullish-only (`??`) let a blank override through as the
    // ENTIRE template, so renderJudgePrompt emitted just the injection clause
    // plus the defensively-appended EXPECTED/ACTUAL fences — a judge call with
    // no grading instruction at all. A blank override is no override. (The
    // evaluator and the test-case invariant both guard this too; this is the
    // last line of defense for any other caller.)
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
      // EVALSVC-PERF-001: judge calls are a SEPARATE request stream from the
      // worker's model-under-test call, fired synchronously inside the same
      // job for judge-based eval types — without this, they were entirely
      // unthrottled and could push real provider volume to ~2x the configured
      // per-provider cap when judge provider == model provider. Shared with
      // eval-cell.worker.ts's own acquire() call via the same DI singleton.
      await this.rateLimiter.acquire(provider);
      const result = await driver.invoke({
        systemPrompt:
          'You are an evaluation judge. Always call record_verdict with your decision.',
        userPrompt,
        tools: [VERDICT_TOOL],
        modelId,
        timeoutMs: JUDGE_TIMEOUT_MS,
        forceToolUse: 'ANY',
        // N9: no external abort to wire — JUDGE_TIMEOUT_MS (via effectiveSignal
        // in the driver) is the cancellation mechanism. Omit abortSignal rather
        // than passing a decorative controller that never fires.
        apiKey,
        baseUrl,
        temperature: JUDGE_TEMPERATURE,
        seed: JUDGE_SEED,
      });
      const call = result.toolCalls[0];
      if (!call || call.name !== 'record_verdict') {
        // eval-svc-02-F2: a judge that emits no record_verdict call produced no
        // real verdict — flag it unavailable (like the driver-error and
        // malformed-args branches) so the evaluator maps it to
        // JUDGE_UNAVAILABLE instead of scoring it as a genuine FAILED against
        // the model under test.
        return {
          equivalent: false,
          unavailable: true,
          reasoning:
            'JUDGE_UNAVAILABLE (NO_VERDICT): judge did not call record_verdict',
        };
      }
      // L10: strictly validate the verdict args. A non-boolean `equivalent`
      // (e.g. stringy `"false"`) fails the schema and is treated as the judge
      // being unavailable — never silently coerced to a pass.
      const parsed = RecordVerdictArgsSchema.safeParse(call.args);
      if (!parsed.success) {
        return {
          equivalent: false,
          unavailable: true,
          reasoning: `JUDGE_UNAVAILABLE (MALFORMED_VERDICT): record_verdict args failed validation: ${parsed.error.issues
            .map((i) => i.message)
            .join('; ')}`,
        };
      }
      return {
        equivalent: parsed.data.equivalent,
        reasoning: parsed.data.reasoning,
      };
    } catch (e) {
      const code = e instanceof DriverError ? e.code : 'UNKNOWN';
      return {
        equivalent: false,
        unavailable: true,
        reasoning: `JUDGE_UNAVAILABLE (${code}): ${(e as Error).message}`,
      };
    }
  }
}
