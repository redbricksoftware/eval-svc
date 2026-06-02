import Anthropic from '@anthropic-ai/sdk';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import type { DriverInvokeOpts, DriverResult, LLMDriver } from '../types.js';
import { DriverError, driverErrorCodeForStatus } from '../errors.js';
import {
  extractAnthropicToolCalls,
  toAnthropicTools,
} from '../toolTranslator.js';
import { effectiveSignal, isTimeoutAbort } from './timeout.js';
import { AnthropicResponseSchema, safeParseResponse } from './response-schemas.js';

export class AnthropicDriver implements LLMDriver {
  readonly provider = EvalProviderENUM.ANTHROPIC;

  async invoke(opts: DriverInvokeOpts): Promise<DriverResult> {
    if (!opts.apiKey) {
      throw new DriverError(
        'PROVIDER_AUTH_FAIL',
        'ANTHROPIC_API_KEY is not set',
      );
    }

    // maxRetries: 0 — the cell loop owns retry policy; SDK retries would mask
    // the real error code (e.g. a 429 retried over a single nock interceptor
    // surfaces as APIConnectionTimeoutError with no .status).
    const client = new Anthropic({ apiKey: opts.apiKey, maxRetries: 0 });
    const start = Date.now();

    let raw: unknown;
    try {
      raw = await client.messages.create(
        {
          model: opts.modelId,
          max_tokens: 1024,
          system: opts.systemPrompt,
          messages: [{ role: 'user', content: opts.userPrompt }],
          tools: toAnthropicTools(opts.tools),
          tool_choice:
            opts.forceToolUse === 'ANY' ? { type: 'any' } : { type: 'auto' },
          // Anthropic supports temperature; it has no seed parameter (H10).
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
      throw mapAnthropicError(e);
    }

    // M11: validate the fields we read against a minimal Zod schema so a future
    // field rename fails loudly rather than silently zeroing tokens (cf. C1).
    const { value: r } = safeParseResponse(AnthropicResponseSchema, raw);
    const content = r?.content ?? [];
    const textBlock = content.find((b) => b.type === 'text');
    return {
      rawResponse: raw,
      toolCalls: extractAnthropicToolCalls(raw),
      textContent: textBlock?.text ?? null,
      tokens: {
        in: r?.usage?.input_tokens ?? 0,
        out: r?.usage?.output_tokens ?? 0,
        cached: r?.usage?.cache_read_input_tokens,
      },
      latencyMs: Date.now() - start,
    };
  }
}

function mapAnthropicError(e: unknown): DriverError {
  const status =
    (e as { status?: number; statusCode?: number })?.status ??
    (e as { statusCode?: number })?.statusCode;
  const msg = (e as { message?: string })?.message ?? 'unknown anthropic error';
  const code = driverErrorCodeForStatus(status);
  if (code) return new DriverError(code, msg, e);
  if (
    isTimeoutAbort(e) ||
    msg.toLowerCase().includes('timeout') ||
    (e as { name?: string })?.name === 'AbortError'
  ) {
    return new DriverError('PROVIDER_TIMEOUT', msg, e);
  }
  return new DriverError('PROVIDER_5XX', msg, e);
}
