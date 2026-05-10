import Anthropic from '@anthropic-ai/sdk';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import type { DriverInvokeOpts, DriverResult, LLMDriver } from '../types';
import { DriverError } from '../errors';
import { extractAnthropicToolCalls, toAnthropicTools } from '../toolTranslator';

export class AnthropicDriver implements LLMDriver {
  readonly provider = EvalProviderENUM.ANTHROPIC;

  async invoke(opts: DriverInvokeOpts): Promise<DriverResult> {
    if (!opts.apiKey) {
      throw new DriverError('PROVIDER_AUTH_FAIL', 'ANTHROPIC_API_KEY is not set');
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
          tools: toAnthropicTools(opts.tools) as never,
          tool_choice: opts.forceToolUse === 'ANY' ? { type: 'any' } : { type: 'auto' },
        },
        { signal: opts.abortSignal, timeout: opts.timeoutMs },
      );
    } catch (e) {
      throw mapAnthropicError(e);
    }

    const r = raw as {
      content: Array<{ type: string; text?: string }>;
      usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number };
    };
    const textBlock = r.content.find((b) => b.type === 'text');
    return {
      rawResponse: raw,
      toolCalls: extractAnthropicToolCalls(raw),
      textContent: textBlock?.text ?? null,
      tokens: {
        in: r.usage?.input_tokens ?? 0,
        out: r.usage?.output_tokens ?? 0,
        cached: r.usage?.cache_read_input_tokens,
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
  if (status === 429) return new DriverError('PROVIDER_RATE_LIMIT', msg, e);
  if (status === 401 || status === 403) return new DriverError('PROVIDER_AUTH_FAIL', msg, e);
  if (typeof status === 'number' && status >= 500 && status < 600) {
    return new DriverError('PROVIDER_5XX', msg, e);
  }
  if (msg.toLowerCase().includes('timeout') || (e as { name?: string })?.name === 'AbortError') {
    return new DriverError('PROVIDER_TIMEOUT', msg, e);
  }
  return new DriverError('PROVIDER_5XX', msg, e);
}
