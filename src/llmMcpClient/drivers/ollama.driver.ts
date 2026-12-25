import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import type { DriverInvokeOpts, DriverResult, LLMDriver } from '../types.js';
import { DriverError, isConnectionRefused } from '../errors.js';
import {
  extractOpenAICompatibleToolCalls,
  toOpenAICompatibleTools,
} from '../toolTranslator.js';
import {
  fetchOllamaPinned,
  OllamaSsrfBlockedError,
} from '../ollama-ssrf.guard.js';
import { MAX_OUTPUT_TOKENS } from './output-budget.js';
import { effectiveSignal, isTimeoutAbort } from './timeout.js';
import {
  OllamaResponseSchema,
  ollamaFinishReason,
  safeParseResponse,
} from './response-schemas.js';

export class OllamaDriver implements LLMDriver {
  readonly provider = EvalProviderENUM.OLLAMA;

  async invoke(opts: DriverInvokeOpts): Promise<DriverResult> {
    const baseUrl = opts.baseUrl ?? 'http://localhost:11434';
    const start = Date.now();

    // Tools and json_object mode conflict, so a call has one or the other.
    const hasTools = opts.tools.length > 0;

    let resp: Response;
    try {
      // EVALSVC-SEC-001/SEC-002: fetchOllamaPinned re-validates + DNS-pins on
      // every call (DNS rebinding can change resolution between the settings
      // write and this run) in every environment, not just production.
      resp = await fetchOllamaPinned(baseUrl, '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: opts.modelId,
          max_tokens: MAX_OUTPUT_TOKENS,
          messages: [
            { role: 'system', content: opts.systemPrompt },
            {
              role: 'user',
              content: opts.userPrompt,
              ...(opts.images && opts.images.length > 0
                ? { images: opts.images.map((img) => img.dataBase64) }
                : {}),
            },
          ],
          ...(hasTools
            ? {
                tools: toOpenAICompatibleTools(opts.tools),
                tool_choice: opts.forceToolUse === 'ANY' ? 'required' : 'auto',
              }
            : opts.outputSchema
              ? {
                  response_format: {
                    type: 'json_schema',
                    json_schema: {
                      name: 'eval_output',
                      schema: opts.outputSchema,
                    },
                  },
                }
              : opts.responseFormat === 'json'
                ? { response_format: { type: 'json_object' } }
                : {}),
          // OpenAI-compatible chat endpoint accepts temperature + seed (H10).
          ...(opts.temperature !== undefined
            ? { temperature: opts.temperature }
            : {}),
          ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
        }),
        // H6: compose the caller abort with a wall-clock timeout — Ollama had
        // NO timeout before, so a hung local server pinned a worker forever.
        signal: effectiveSignal({
          abortSignal: opts.abortSignal,
          timeoutMs: opts.timeoutMs,
        }),
      });
    } catch (e) {
      if (e instanceof OllamaSsrfBlockedError) {
        throw new DriverError('SSRF_BLOCKED', e.message, e);
      }
      const msg = (e as { message?: string })?.message ?? 'fetch failed';
      // ollamadriver-1-3: a wall-clock expiry and a caller-owned cancel are both
      // aborts, but they are NOT the same error. PROVIDER_TIMEOUT is retriable;
      // re-dispatching a run the caller deliberately cancelled is not. Order
      // matters: the TimeoutError reason wins, so a caller that implements its
      // own wall clock can opt into the timeout bucket by aborting WITH a
      // TimeoutError reason (the reason propagates through AbortSignal.any).
      if (isTimeoutAbort(e)) {
        throw new DriverError('PROVIDER_TIMEOUT', msg, e);
      }
      if ((e as { name?: string })?.name === 'AbortError') {
        // Only the caller's signal can be aborted without a TimeoutError reason;
        // the composed wall clock always aborts with one. If the caller's signal
        // is not aborted, the abort came from the wall clock (or an SDK-internal
        // abort) and stays in the timeout bucket.
        if (opts.abortSignal?.aborted) {
          throw new DriverError('CANCELLED', msg, e);
        }
        throw new DriverError('PROVIDER_TIMEOUT', msg, e);
      }
      // Node fetch errors for ECONNREFUSED surface as a TypeError whose cause
      // carries the errno — isConnectionRefused walks both the top-level code
      // and the nested cause (shared with anthropic/openai/gemini drivers,
      // whose SDKs nest the same errno one level deeper).
      if (isConnectionRefused(e)) {
        throw new DriverError(
          'CONNECTION_REFUSED',
          `Ollama unreachable: ${msg}`,
          e,
        );
      }
      throw new DriverError('PROVIDER_5XX', msg, e);
    }

    if (resp.status === 429)
      throw new DriverError('PROVIDER_RATE_LIMIT', 'Ollama 429');
    if (resp.status === 401 || resp.status === 403) {
      throw new DriverError('PROVIDER_AUTH_FAIL', `Ollama ${resp.status}`);
    }
    if (resp.status >= 500) {
      // L7: include the provider body so a 5xx isn't an opaque status code.
      const body = await readBodySafely(resp);
      throw new DriverError('PROVIDER_5XX', `Ollama ${resp.status}: ${body}`);
    }
    // L7: any OTHER non-OK 4xx (e.g. 400 bad request, 404 model-not-found) is a
    // client error — bucket it as PROVIDER_BAD_REQUEST with the provider body,
    // distinct from MODEL_TOOL_UNSUPPORTED (which is a tool-support inference
    // from a 200 response). A missing model surfaces here, not as a 200.
    if (!resp.ok) {
      const body = await readBodySafely(resp);
      throw new DriverError(
        'PROVIDER_BAD_REQUEST',
        `Ollama ${resp.status}: ${body}`,
      );
    }

    // ollamadriver-1-2: parse the 2xx body ourselves instead of calling
    // resp.json() bare. A 200 carrying a proxy's HTML error page or an empty
    // body threw a raw SyntaxError straight past the DriverError taxonomy, and
    // consumers then bucketed it as retriable PROVIDER_5XX / UNKNOWN_ERROR.
    // Reading the text first (rather than clone()-ing around a failed json())
    // also keeps the offending body available for the error message.
    let bodyText: string;
    try {
      bodyText = await resp.text();
    } catch (e) {
      throw new DriverError(
        'PROVIDER_INVALID_RESPONSE',
        `Ollama ${resp.status}: response body could not be read: ${
          (e as { message?: string })?.message ?? 'read failed'
        }`,
        e,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(bodyText);
    } catch (e) {
      throw new DriverError(
        'PROVIDER_INVALID_RESPONSE',
        `Ollama ${resp.status}: response body is not JSON: ${truncateBody(bodyText)}`,
        e,
      );
    }
    // M11: validate the fields we read against a minimal Zod schema.
    const { value: parsed } = safeParseResponse(
      OllamaResponseSchema,
      raw,
      'ollama',
    );

    const toolCalls = extractOpenAICompatibleToolCalls(raw);
    const message = parsed?.choices?.[0]?.message;
    const text = message?.content ?? null;

    // MODEL_TOOL_UNSUPPORTED — no tool_calls AND no prose. The cell loop
    // translates "empty toolCalls + prose" (i.e. text non-empty) to NO_TOOL_CALL
    // upstream — that's not our job here.
    //
    // ollamadriver-1-1: this inference is only valid when tools were ACTUALLY
    // requested. On the prose/JSON-eval path (`tools: []` — how
    // eval-cell.worker invokes every live cell) no tool call was ever possible,
    // so an empty completion says nothing about the model's tool support: it is
    // an empty model output the consumer must grade (the worker's JSON.parse
    // yields MODEL_OUTPUT_INVALID_JSON → FAILED, and the evaluator's text path
    // yields NO_MODEL_OUTPUT). Throwing here instead forced the cell to ERRORED
    // under a diagnosis that was structurally impossible to be true.
    const noToolCalls = toolCalls.length === 0;
    const noProse =
      !message || message.content === '' || message.content == null;
    if (hasTools && noToolCalls && noProse) {
      throw new DriverError(
        'MODEL_TOOL_UNSUPPORTED',
        `Ollama model ${opts.modelId} returned no tool call and no prose — likely missing tool support`,
      );
    }

    return {
      rawResponse: raw,
      toolCalls,
      textContent: text,
      tokens: {
        in: parsed?.usage?.prompt_tokens ?? 0,
        out: parsed?.usage?.completion_tokens ?? 0,
      },
      latencyMs: Date.now() - start,
      // Phase B: bucket a `length` finish_reason (truncation) or a
      // `content_filter` refusal as ERRORED downstream, not FAILED.
      finishReason: ollamaFinishReason(parsed),
    };
  }
}

/**
 * L7: read an error response body for inclusion in the DriverError message,
 * bounded and crash-proof. Never throws (a body that's already consumed or a
 * read error just yields '<no body>'); truncated so a large HTML error page
 * can't bloat the persisted errorMessage.
 */
async function readBodySafely(resp: Response): Promise<string> {
  try {
    return truncateBody(await resp.text());
  } catch {
    return '<no body>';
  }
}

/** Max chars of a provider body echoed into a DriverError message. */
const MAX_BODY_CHARS = 500;

/**
 * Bound a provider body for inclusion in an error message. Shared by the error
 * -status path (readBodySafely) and the ollamadriver-1-2 unparseable-2xx path so
 * both cap identically — a large HTML error page must not bloat the persisted
 * `errorMessage`, and an empty body must read as `<no body>` rather than ''.
 */
function truncateBody(text: string): string {
  if (!text) return '<no body>';
  return text.length > MAX_BODY_CHARS
    ? `${text.slice(0, MAX_BODY_CHARS)}…`
    : text;
}
