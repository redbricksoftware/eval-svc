import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import type { DriverInvokeOpts, DriverResult, LLMDriver } from '../types.js';
import { DriverError } from '../errors.js';
import {
  extractOpenAICompatibleToolCalls,
  toOpenAICompatibleTools,
} from '../toolTranslator.js';
import {
  fetchOllamaPinned,
  OllamaSsrfBlockedError,
} from '../ollama-ssrf.guard.js';
import { effectiveSignal, isTimeoutAbort } from './timeout.js';
import { OllamaResponseSchema, safeParseResponse } from './response-schemas.js';

export class OllamaDriver implements LLMDriver {
  readonly provider = EvalProviderENUM.OLLAMA;

  async invoke(opts: DriverInvokeOpts): Promise<DriverResult> {
    const baseUrl = opts.baseUrl ?? 'http://localhost:11434';
    const start = Date.now();

    // JSON-eval prose calls (no tools requested) expect JSON output. Pass
    // response_format to constrain Ollama to valid JSON; omit it on tool-use
    // calls (e.g. the judge) because structured tool-call format and json_object
    // mode conflict. Text evals (RUBRIC / TEXT_CLOSE) judge the raw prose and
    // never hit this path with response_format expectations.
    const isProseJsonCall = opts.tools.length === 0;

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
          messages: [
            { role: 'system', content: opts.systemPrompt },
            { role: 'user', content: opts.userPrompt },
          ],
          ...(isProseJsonCall
            ? { response_format: { type: 'json_object' } }
            : {
                tools: toOpenAICompatibleTools(opts.tools),
                tool_choice: opts.forceToolUse === 'ANY' ? 'required' : 'auto',
              }),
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
      if (
        isTimeoutAbort(e) ||
        (e as { name?: string })?.name === 'AbortError'
      ) {
        throw new DriverError('PROVIDER_TIMEOUT', msg, e);
      }
      // Node fetch errors for ECONNREFUSED surface as a TypeError whose cause
      // carries the errno. Check both the top-level code and the nested cause.
      const cause = (e as { cause?: { code?: string } })?.cause;
      const errno = (e as { code?: string })?.code ?? cause?.code ?? '';
      if (errno === 'ECONNREFUSED') {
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

    const raw: unknown = await resp.json();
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
    const noToolCalls = toolCalls.length === 0;
    const noProse =
      !message || message.content === '' || message.content == null;
    if (noToolCalls && noProse) {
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
  const MAX = 500;
  try {
    const text = await resp.text();
    if (!text) return '<no body>';
    return text.length > MAX ? `${text.slice(0, MAX)}…` : text;
  } catch {
    return '<no body>';
  }
}
