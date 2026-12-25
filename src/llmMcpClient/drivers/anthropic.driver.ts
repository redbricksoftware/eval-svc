import Anthropic from '@anthropic-ai/sdk';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import type { DriverInvokeOpts, DriverResult, LLMDriver } from '../types.js';
import {
  DriverError,
  driverErrorCodeForStatus,
  isConnectionRefused,
} from '../errors.js';
import {
  extractAnthropicText,
  extractAnthropicToolCalls,
  toAnthropicTools,
} from '../toolTranslator.js';
import { effectiveSignal, isTimeoutAbort } from './timeout.js';
import {
  AnthropicResponseSchema,
  anthropicFinishReason,
  safeParseResponse,
} from './response-schemas.js';
import { MAX_OUTPUT_TOKENS } from './output-budget.js';
import { rejectsForcedToolChoice } from './sampling-params-policy.js';
import { normalizeSchemaForStrictOutput } from '../output-contract.js';

/**
 * Stands in for a forced tool on models that reject one. The call is then not
 * guaranteed; a reply without one is handled by the caller as a missing call.
 */
const CALL_A_TOOL_INSTRUCTION =
  'Respond only by calling one of the provided tools. Do not answer in text.';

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

    const mustCallTool = opts.forceToolUse === 'ANY';
    const canForce = !rejectsForcedToolChoice(opts.modelId);

    const userContent =
      opts.images && opts.images.length > 0
        ? [
            ...opts.images.map((img) => ({
              type: 'image' as const,
              source: {
                type: 'base64' as const,
                media_type: img.mimeType as
                  'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp',
                data: img.dataBase64,
              },
            })),
            { type: 'text' as const, text: opts.userPrompt },
          ]
        : opts.userPrompt;

    let raw: unknown;
    try {
      raw = await client.messages.create(
        {
          model: opts.modelId,
          // L5: shared cap (also the cost estimator's worst-case output budget).
          max_tokens: MAX_OUTPUT_TOKENS,
          system:
            mustCallTool && !canForce
              ? `${opts.systemPrompt}\n\n${CALL_A_TOOL_INSTRUCTION}`
              : opts.systemPrompt,
          messages: [{ role: 'user', content: userContent }],
          tools: toAnthropicTools(opts.tools),
          tool_choice:
            mustCallTool && canForce ? { type: 'any' } : { type: 'auto' },
          ...(opts.outputSchema && opts.tools.length === 0
            ? {
                output_config: {
                  format: {
                    type: 'json_schema' as const,
                    schema: normalizeSchemaForStrictOutput(opts.outputSchema),
                  },
                },
              }
            : {}),
          // opts.temperature and opts.seed are not sent: API version 2026-10-21
          // returns a 400 for a sampling parameter on every model, and Anthropic
          // has no seed (H10). Verdicts rely on the fixed system + prompt.
        },
        // H6: route timeout through a composed AbortSignal so behavior is
        // uniform across drivers and not dependent on the SDK's own timeout arg.
        // The SDK refuses a large max_tokens without streaming, unless it is told
        // how long the call may take.
        {
          timeout: opts.timeoutMs,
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
    const { value: r } = safeParseResponse(
      AnthropicResponseSchema,
      raw,
      'anthropic',
    );
    return {
      rawResponse: raw,
      toolCalls: extractAnthropicToolCalls(raw),
      // eval-svc-03-F4: read text from the untyped `raw` (like toolCalls) so a
      // Zod schema mismatch that nulls `r` doesn't ALSO drop the model's text.
      // `tokens` stay sourced from the validated `r` — the M11 loud-fail-to-zero
      // on schema mismatch is intentional for token/cost accuracy.
      textContent: extractAnthropicText(raw),
      tokens: {
        in: r?.usage?.input_tokens ?? 0,
        out: r?.usage?.output_tokens ?? 0,
        cached: r?.usage?.cache_read_input_tokens,
      },
      latencyMs: Date.now() - start,
      // Phase B: normalized finish reason so the cell-scoring path can bucket a
      // truncated (max_tokens) or refused response as ERRORED, not FAILED.
      finishReason: anthropicFinishReason(r),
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
  // eval-svc-02-F1: a non-401/403/429/5xx 4xx is a client error (bad request,
  // model-not-found, etc.) — NOT retriable. Return PROVIDER_BAD_REQUEST so the
  // cell loop does not retry on paid Anthropic quota. Mirrors the Ollama driver.
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return new DriverError('PROVIDER_BAD_REQUEST', msg, e);
  }
  // L6: classify timeout/abort via SDK error CLASS, not message text. The
  // composed effectiveSignal aborts on either the wall-clock timeout
  // (APIConnectionTimeoutError) or a caller abort (APIUserAbortError); both are
  // the timeout bucket here. isTimeoutAbort() still covers a raw TimeoutError
  // DOMException surfaced without the SDK wrapper.
  if (
    e instanceof Anthropic.APIConnectionTimeoutError ||
    e instanceof Anthropic.APIUserAbortError ||
    isTimeoutAbort(e)
  ) {
    return new DriverError('PROVIDER_TIMEOUT', msg, e);
  }
  // RW-POLISH-eval-2: a refused connection (host down, local proxy misconfig)
  // reaches here as an `Anthropic.APIConnectionError` with no `.status` — the
  // SDK wraps the raw fetch rejection one level under `.cause`. Still
  // retriable (same as the PROVIDER_5XX fallback below) but this gives it the
  // specific, correctly-named code instead of an opaque catch-all. Mirrors
  // ollama.driver.ts's explicit ECONNREFUSED branch.
  if (isConnectionRefused(e)) {
    return new DriverError('CONNECTION_REFUSED', msg, e);
  }
  return new DriverError('PROVIDER_5XX', msg, e);
}
