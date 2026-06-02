import OpenAI from 'openai';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import type { DriverInvokeOpts, DriverResult, LLMDriver } from '../types.js';
import { DriverError, driverErrorCodeForStatus } from '../errors.js';
import { extractOpenAIToolCalls, toOpenAITools } from '../toolTranslator.js';
import { effectiveSignal, isTimeoutAbort } from './timeout.js';

export class OpenAIDriver implements LLMDriver {
  readonly provider = EvalProviderENUM.OPENAI;

  async invoke(opts: DriverInvokeOpts): Promise<DriverResult> {
    if (!opts.apiKey)
      throw new DriverError('PROVIDER_AUTH_FAIL', 'OPENAI_API_KEY is not set');

    // maxRetries: 0 — the cell loop owns retry policy; SDK retries mask the
    // real error code over a single nock interceptor (see anthropic.driver.ts).
    const client = new OpenAI({ apiKey: opts.apiKey, maxRetries: 0 });
    const start = Date.now();

    let raw: unknown;
    try {
      raw = await client.responses.create(
        {
          model: opts.modelId,
          instructions: opts.systemPrompt,
          input: opts.userPrompt,
          tools: toOpenAITools(opts.tools) as never,
          tool_choice: opts.forceToolUse === 'ANY' ? 'required' : 'auto',
          // Responses API supports temperature (H10). It has NO top-level
          // `seed` parameter (unlike the legacy Chat Completions API), so seed
          // is intentionally not forwarded here.
          ...(opts.temperature !== undefined
            ? { temperature: opts.temperature }
            : {}),
        },
        // H6: route timeout through a composed AbortSignal so behavior is
        // uniform across drivers and not dependent on the SDK's own timeout arg.
        {
          signal: effectiveSignal({
            abortSignal: opts.abortSignal,
            timeoutMs: opts.timeoutMs,
          }),
        },
      );
    } catch (e) {
      throw mapOpenAIError(e);
    }

    // Responses API usage shape: input_tokens / output_tokens /
    // input_tokens_details.cached_tokens (NOT the Chat-Completions
    // prompt_tokens/completion_tokens names — using those zeroed all cost, C1).
    const r = raw as {
      output?: Array<{ type: string; content?: Array<{ text?: string }> }>;
      output_text?: string;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        input_tokens_details?: { cached_tokens?: number };
      };
    };
    return {
      rawResponse: raw,
      toolCalls: extractOpenAIToolCalls(raw),
      textContent: r.output_text ?? null,
      tokens: {
        in: r.usage?.input_tokens ?? 0,
        out: r.usage?.output_tokens ?? 0,
        cached: r.usage?.input_tokens_details?.cached_tokens,
      },
      latencyMs: Date.now() - start,
    };
  }
}

function mapOpenAIError(e: unknown): DriverError {
  const status = (e as { status?: number })?.status;
  const msg = (e as { message?: string })?.message ?? 'unknown openai error';
  const code = driverErrorCodeForStatus(status);
  if (code) return new DriverError(code, msg, e);
  if (isTimeoutAbort(e) || (e as { name?: string })?.name === 'AbortError')
    return new DriverError('PROVIDER_TIMEOUT', msg, e);
  return new DriverError('PROVIDER_5XX', msg, e);
}
