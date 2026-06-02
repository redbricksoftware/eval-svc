import { GoogleGenerativeAI } from '@google/generative-ai';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import type { DriverInvokeOpts, DriverResult, LLMDriver } from '../types.js';
import { DriverError, driverErrorCodeForStatus } from '../errors.js';
import { extractGeminiToolCalls, toGeminiTools } from '../toolTranslator.js';
import { effectiveSignal } from './timeout.js';

export class GeminiDriver implements LLMDriver {
  readonly provider = EvalProviderENUM.GEMINI;

  async invoke(opts: DriverInvokeOpts): Promise<DriverResult> {
    if (!opts.apiKey)
      throw new DriverError('PROVIDER_AUTH_FAIL', 'GEMINI_API_KEY is not set');

    const genai = new GoogleGenerativeAI(opts.apiKey);
    // Gemini supports both temperature and seed via generationConfig (H10).
    const generationConfig: Record<string, number> = {};
    if (opts.temperature !== undefined)
      generationConfig.temperature = opts.temperature;
    if (opts.seed !== undefined) generationConfig.seed = opts.seed;
    const model = genai.getGenerativeModel({
      model: opts.modelId,
      systemInstruction: opts.systemPrompt,
      tools: toGeminiTools(opts.tools) as never,
      toolConfig:
        opts.forceToolUse === 'ANY'
          ? { functionCallingConfig: { mode: 'ANY' } as never }
          : { functionCallingConfig: { mode: 'AUTO' } as never },
      ...(Object.keys(generationConfig).length > 0
        ? { generationConfig: generationConfig as never }
        : {}),
    });

    const start = Date.now();
    let raw: unknown;
    // The @google/generative-ai SDK can hang indefinitely on a slow/unresponsive
    // Gemini endpoint. opts.timeoutMs MUST be enforced or an unresponsive call
    // pins a BullMQ worker slot and the run never finalizes. We wrap the SDK call
    // in a Promise.race against a wall-clock timer. The installed SDK
    // (@google/generative-ai >= 0.24) also accepts an AbortSignal via
    // SingleRequestOptions, so we forward opts.abortSignal too — but the race is
    // the hard guarantee regardless of SDK behavior.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const sdkCall = model
        .generateContent(
          {
            contents: [{ role: 'user', parts: [{ text: opts.userPrompt }] }],
          },
          // H6: forward the composed (caller + timeout) signal so a
          // signal-aware SDK aborts the in-flight request. The Promise.race
          // below remains the hard wall-clock guarantee regardless.
          {
            signal: effectiveSignal({
              abortSignal: opts.abortSignal,
              timeoutMs: opts.timeoutMs,
            }),
          },
        )
        .then((r) => r.response);
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new DriverError('PROVIDER_TIMEOUT', 'Gemini timeout')),
          opts.timeoutMs,
        );
      });
      raw = await Promise.race([sdkCall, timeout]);
    } catch (e) {
      // Preserve a DriverError thrown by the timeout race verbatim; only map
      // raw SDK errors through the status/message classifier.
      throw e instanceof DriverError ? e : mapGeminiError(e);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    const r = raw as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        cachedContentTokenCount?: number;
      };
    };
    const textPart = r.candidates?.[0]?.content?.parts?.find(
      (p) => typeof p.text === 'string',
    );
    return {
      rawResponse: raw,
      toolCalls: extractGeminiToolCalls(raw),
      textContent: textPart?.text ?? null,
      tokens: {
        in: r.usageMetadata?.promptTokenCount ?? 0,
        out: r.usageMetadata?.candidatesTokenCount ?? 0,
        cached: r.usageMetadata?.cachedContentTokenCount,
      },
      latencyMs: Date.now() - start,
    };
  }
}

function mapGeminiError(e: unknown): DriverError {
  const msg = (e as { message?: string })?.message ?? 'unknown gemini error';
  // GoogleGenerativeAIFetchError exposes .status (number) directly. Prefer
  // that — message-text matching is unreliable because the SDK's error string
  // embeds "GenerativeAI", which a naive `/rate/i` regex matches against.
  const status = (e as { status?: number })?.status;
  const code = driverErrorCodeForStatus(status);
  if (code) return new DriverError(code, msg, e);
  // Status-undefined fallback — older SDK versions encoded status into msg only.
  if (/\b429\b|rate[ -]?limit/i.test(msg))
    return new DriverError('PROVIDER_RATE_LIMIT', msg, e);
  if (/\b401\b|\b403\b|API key|permission/i.test(msg))
    return new DriverError('PROVIDER_AUTH_FAIL', msg, e);
  if (/\b5\d\d\b/.test(msg)) return new DriverError('PROVIDER_5XX', msg, e);
  if (/abort|timeout/i.test(msg))
    return new DriverError('PROVIDER_TIMEOUT', msg, e);
  return new DriverError('PROVIDER_5XX', msg, e);
}
