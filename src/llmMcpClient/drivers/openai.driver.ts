import OpenAI from 'openai';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import type { DriverInvokeOpts, DriverResult, LLMDriver } from '../types.js';
import {
  DriverError,
  driverErrorCodeForStatus,
  isConnectionRefused,
} from '../errors.js';
import { extractOpenAIToolCalls, toOpenAITools } from '../toolTranslator.js';
import { MAX_OUTPUT_TOKENS } from './output-budget.js';
import { effectiveSignal, isTimeoutAbort } from './timeout.js';
import {
  OpenAIResponseSchema,
  openaiFinishReason,
  safeParseResponse,
} from './response-schemas.js';
import { omitsSamplingParams } from './sampling-params-policy.js';
import { isStrictJsonSchema } from '../output-contract.js';

export class OpenAIDriver implements LLMDriver {
  readonly provider = EvalProviderENUM.OPENAI;

  async invoke(opts: DriverInvokeOpts): Promise<DriverResult> {
    if (!opts.apiKey)
      throw new DriverError('PROVIDER_AUTH_FAIL', 'OPENAI_API_KEY is not set');

    // maxRetries: 0 — the cell loop owns retry policy; SDK retries mask the
    // real error code over a single nock interceptor (see anthropic.driver.ts).
    const client = new OpenAI({ apiKey: opts.apiKey, maxRetries: 0 });
    const start = Date.now();

    const input =
      opts.images && opts.images.length > 0
        ? [
            {
              role: 'user' as const,
              content: [
                { type: 'input_text' as const, text: opts.userPrompt },
                ...opts.images.map((img) => ({
                  type: 'input_image' as const,
                  image_url: `data:${img.mimeType};base64,${img.dataBase64}`,
                  detail: 'auto' as const,
                })),
              ],
            },
          ]
        : opts.userPrompt;

    let raw: unknown;
    try {
      raw = await client.responses.create(
        {
          model: opts.modelId,
          instructions: opts.systemPrompt,
          input,
          max_output_tokens: MAX_OUTPUT_TOKENS,
          tools: toOpenAITools(opts.tools),
          tool_choice: opts.forceToolUse === 'ANY' ? 'required' : 'auto',
          ...(opts.outputSchema && opts.tools.length === 0
            ? {
                text: {
                  format: {
                    type: 'json_schema' as const,
                    name: 'eval_output',
                    schema: opts.outputSchema,
                    strict: isStrictJsonSchema(opts.outputSchema),
                  },
                },
              }
            : {}),
          // Responses API has NO top-level `seed` parameter (unlike the legacy
          // Chat Completions API), so seed is intentionally not forwarded here.
          // Phase A: reasoning models (o-series, GPT-5 reasoning family) reject
          // a non-default temperature — omit it there; they steer via
          // reasoning.effort, not sampling.
          ...(opts.temperature !== undefined &&
          !omitsSamplingParams(this.provider, opts.modelId)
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

    // M11: validate the fields we read against a minimal Zod schema. Responses
    // API usage shape is input_tokens / output_tokens /
    // input_tokens_details.cached_tokens (NOT the Chat-Completions
    // prompt_tokens/completion_tokens names — using those zeroed all cost, C1).
    const { value: r } = safeParseResponse(OpenAIResponseSchema, raw, 'openai');
    const toolCalls = extractOpenAIToolCalls(raw);
    return {
      rawResponse: raw,
      toolCalls,
      textContent: r?.output_text ?? null,
      tokens: {
        in: r?.usage?.input_tokens ?? 0,
        out: r?.usage?.output_tokens ?? 0,
        cached: r?.usage?.input_tokens_details?.cached_tokens,
      },
      latencyMs: Date.now() - start,
      // Phase B: bucket truncation (incomplete_details.reason=max_output_tokens)
      // and content-filter refusals as ERRORED downstream, not FAILED.
      finishReason: openaiFinishReason(r, toolCalls.length > 0),
    };
  }
}

function mapOpenAIError(e: unknown): DriverError {
  const status = (e as { status?: number })?.status;
  const msg = (e as { message?: string })?.message ?? 'unknown openai error';
  const code = driverErrorCodeForStatus(status);
  if (code) return new DriverError(code, msg, e);
  // eval-svc-02-F1: a non-401/403/429/5xx 4xx (e.g. 400 bad request,
  // 404 model-not-found) is a client error — NOT retriable. Return
  // PROVIDER_BAD_REQUEST. Mirrors the Ollama driver.
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return new DriverError('PROVIDER_BAD_REQUEST', msg, e);
  }
  // L6: classify timeout/abort via SDK error CLASS, not message/name text.
  // effectiveSignal aborts on the wall-clock timeout (APIConnectionTimeoutError)
  // or a caller abort (APIUserAbortError); both map to PROVIDER_TIMEOUT.
  // isTimeoutAbort() covers a raw TimeoutError DOMException without the wrapper.
  if (
    e instanceof OpenAI.APIConnectionTimeoutError ||
    e instanceof OpenAI.APIUserAbortError ||
    isTimeoutAbort(e)
  )
    return new DriverError('PROVIDER_TIMEOUT', msg, e);
  // RW-POLISH-eval-2: a refused connection reaches here as an
  // `OpenAI.APIConnectionError` with no `.status` — the SDK wraps the raw
  // fetch rejection one level under `.cause`. Still retriable (same as the
  // PROVIDER_5XX fallback below) but this gives it the specific, correctly-
  // named code instead of an opaque catch-all. Mirrors ollama.driver.ts's
  // explicit ECONNREFUSED branch.
  if (isConnectionRefused(e)) {
    return new DriverError('CONNECTION_REFUSED', msg, e);
  }
  return new DriverError('PROVIDER_5XX', msg, e);
}
