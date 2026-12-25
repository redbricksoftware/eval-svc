import { GoogleGenAI } from '@google/genai';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import type { DriverInvokeOpts, DriverResult, LLMDriver } from '../types.js';
import {
  DriverError,
  driverErrorCodeForStatus,
  isConnectionRefused,
} from '../errors.js';
import { extractGeminiToolCalls, toGeminiTools } from '../toolTranslator.js';
import { MAX_OUTPUT_TOKENS } from './output-budget.js';
import { effectiveSignal } from './timeout.js';
import {
  GeminiResponseSchema,
  geminiFinishReason,
  safeParseResponse,
} from './response-schemas.js';
import { omitsSamplingParams } from './sampling-params-policy.js';

export class GeminiDriver implements LLMDriver {
  readonly provider = EvalProviderENUM.GEMINI;

  async invoke(opts: DriverInvokeOpts): Promise<DriverResult> {
    if (!opts.apiKey)
      throw new DriverError('PROVIDER_AUTH_FAIL', 'GEMINI_API_KEY is not set');

    // H8: migrated from the deprecated @google/generative-ai to @google/genai
    // (the current Google SDK, per house rule). The new client is constructed
    // with an options object and the call surface is `ai.models.generateContent`
    // — config (systemInstruction / tools / toolConfig / temperature / seed /
    // abortSignal) lives under a single `config` key. The response shape
    // (candidates[].content.parts[].{text,functionCall} + usageMetadata) is
    // unchanged, so the toolTranslator + GeminiResponseSchema port as-is.
    // Stay on v1beta: SDK 3 defaults to v1, which does not serve the
    // `*-latest` aliases or some `-preview` models an eval may target.
    const ai = new GoogleGenAI({ apiKey: opts.apiKey, apiVersion: 'v1beta' });

    const config: Record<string, unknown> = {
      systemInstruction: opts.systemPrompt,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      tools: toGeminiTools(opts.tools),
      toolConfig: {
        functionCallingConfig: {
          mode: opts.forceToolUse === 'ANY' ? 'ANY' : 'AUTO',
        },
      },
      // H6: the new SDK natively honors `abortSignal` (it forwards it to the
      // underlying fetch). effectiveSignal composes the caller's signal with a
      // wall-clock AbortSignal.timeout(timeoutMs), so a hung Gemini call aborts
      // on its own — the bespoke Promise.race the old driver needed is gone.
      abortSignal: effectiveSignal({
        abortSignal: opts.abortSignal,
        timeoutMs: opts.timeoutMs,
      }),
    };
    if (opts.outputSchema && opts.tools.length === 0) {
      config.responseMimeType = 'application/json';
      config.responseJsonSchema = opts.outputSchema;
    } else if (opts.responseFormat === 'json' && opts.tools.length === 0) {
      config.responseMimeType = 'application/json';
    }
    // Gemini supports seed (H10). Phase A: models from Gemini 3 on
    // deprecate or ignore temperature/top_p/top_k — omit temperature there; determinism relies on the fixed system+prompt.
    if (
      opts.temperature !== undefined &&
      !omitsSamplingParams(this.provider, opts.modelId)
    ) {
      config.temperature = opts.temperature;
    }
    if (opts.seed !== undefined) config.seed = opts.seed;

    const parts =
      opts.images && opts.images.length > 0
        ? [
            ...opts.images.map((img) => ({
              inlineData: {
                mimeType: img.mimeType,
                data: img.dataBase64,
              },
            })),
            { text: opts.userPrompt },
          ]
        : [{ text: opts.userPrompt }];

    const start = Date.now();
    let raw: unknown;
    try {
      raw = await ai.models.generateContent({
        model: opts.modelId,
        contents: [{ role: 'user', parts }],
        config,
      });
    } catch (e) {
      throw e instanceof DriverError ? e : mapGeminiError(e);
    }

    // M11: validate the fields we read against a minimal Zod schema.
    const { value: r } = safeParseResponse(GeminiResponseSchema, raw, 'gemini');
    const textPart = r?.candidates?.[0]?.content?.parts?.find(
      (p) => typeof p.text === 'string',
    );
    return {
      rawResponse: raw,
      toolCalls: extractGeminiToolCalls(raw),
      textContent: textPart?.text ?? null,
      tokens: {
        in: r?.usageMetadata?.promptTokenCount ?? 0,
        out:
          (r?.usageMetadata?.candidatesTokenCount ?? 0) +
          (r?.usageMetadata?.thoughtsTokenCount ?? 0),
        cached: r?.usageMetadata?.cachedContentTokenCount,
      },
      latencyMs: Date.now() - start,
      // Phase B: bucket MAX_TOKENS truncation and SAFETY/RECITATION refusals as
      // ERRORED downstream, not FAILED.
      finishReason: geminiFinishReason(r),
    };
  }
}

function mapGeminiError(e: unknown): DriverError {
  const name = (e as { name?: string })?.name;
  const msg = (e as { message?: string })?.message ?? 'unknown gemini error';

  // H6: an aborted fetch (the composed caller/timeout signal fired) surfaces as
  // an AbortError / TimeoutError. The only abort source in this driver is the
  // wall-clock/caller signal, so map it to PROVIDER_TIMEOUT.
  if (name === 'AbortError' || name === 'TimeoutError')
    return new DriverError('PROVIDER_TIMEOUT', msg, e);

  // RW-POLISH-eval-2: a refused connection surfaces as a raw fetch TypeError
  // (`apiCall` calls the global `fetch` directly with no SDK-level wrapping
  // when no retryOptions are configured) — no `.status`, no ApiError name.
  // Still retriable (same as the PROVIDER_5XX fallback below) but this gives
  // it the specific, correctly-named code instead of an opaque catch-all.
  // Mirrors ollama.driver.ts's explicit ECONNREFUSED branch.
  if (isConnectionRefused(e)) {
    return new DriverError('CONNECTION_REFUSED', msg, e);
  }

  // @google/genai ApiError exposes a numeric `status`. Prefer that over
  // message-text matching, which is unreliable because the SDK's error string
  // embeds product names a naive regex can false-match.
  const status = (e as { status?: number })?.status;
  const code = driverErrorCodeForStatus(status);
  if (code) return new DriverError(code, msg, e);
  // eval-svc-02-F1: a non-401/403/429/5xx 4xx (e.g. 400 bad request,
  // 404 model-not-found) is a client error — NOT retriable. Return
  // PROVIDER_BAD_REQUEST. Mirrors the Ollama driver.
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return new DriverError('PROVIDER_BAD_REQUEST', msg, e);
  }
  // Status-undefined fallback — some errors encode the status into msg only.
  if (/\b429\b|rate[ -]?limit/i.test(msg))
    return new DriverError('PROVIDER_RATE_LIMIT', msg, e);
  if (/\b401\b|\b403\b|API key|permission/i.test(msg))
    return new DriverError('PROVIDER_AUTH_FAIL', msg, e);
  if (/\b4\d\d\b/.test(msg) && !/\b429\b/.test(msg))
    return new DriverError('PROVIDER_BAD_REQUEST', msg, e);
  if (/\b5\d\d\b/.test(msg)) return new DriverError('PROVIDER_5XX', msg, e);
  if (/abort|timeout/i.test(msg))
    return new DriverError('PROVIDER_TIMEOUT', msg, e);
  return new DriverError('PROVIDER_5XX', msg, e);
}
