import OpenAI from 'openai';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import type { DriverInvokeOpts, DriverResult, LLMDriver } from '../types';
import { DriverError } from '../errors';
import { extractOpenAIToolCalls, toOpenAITools } from '../toolTranslator';

export class OpenAIDriver implements LLMDriver {
  readonly provider = EvalProviderENUM.OPENAI;

  async invoke(opts: DriverInvokeOpts): Promise<DriverResult> {
    if (!opts.apiKey) throw new DriverError('PROVIDER_AUTH_FAIL', 'OPENAI_API_KEY is not set');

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
        },
        { signal: opts.abortSignal, timeout: opts.timeoutMs },
      );
    } catch (e) {
      throw mapOpenAIError(e);
    }

    const r = raw as {
      output?: Array<{ type: string; content?: Array<{ text?: string }> }>;
      output_text?: string;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };
    return {
      rawResponse: raw,
      toolCalls: extractOpenAIToolCalls(raw),
      textContent: r.output_text ?? null,
      tokens: {
        in: r.usage?.prompt_tokens ?? 0,
        out: r.usage?.completion_tokens ?? 0,
        cached: r.usage?.prompt_tokens_details?.cached_tokens,
      },
      latencyMs: Date.now() - start,
    };
  }
}

function mapOpenAIError(e: unknown): DriverError {
  const status = (e as { status?: number })?.status;
  const msg = (e as { message?: string })?.message ?? 'unknown openai error';
  if (status === 429) return new DriverError('PROVIDER_RATE_LIMIT', msg, e);
  if (status === 401 || status === 403) return new DriverError('PROVIDER_AUTH_FAIL', msg, e);
  if (typeof status === 'number' && status >= 500 && status < 600) {
    return new DriverError('PROVIDER_5XX', msg, e);
  }
  if ((e as { name?: string })?.name === 'AbortError') return new DriverError('PROVIDER_TIMEOUT', msg, e);
  return new DriverError('PROVIDER_5XX', msg, e);
}
