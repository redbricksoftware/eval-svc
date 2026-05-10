import { GoogleGenerativeAI } from '@google/generative-ai';
import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import type { DriverInvokeOpts, DriverResult, LLMDriver } from '../types';
import { DriverError } from '../errors';
import { extractGeminiToolCalls, toGeminiTools } from '../toolTranslator';

export class GeminiDriver implements LLMDriver {
  readonly provider = EvalProviderENUM.GEMINI;

  async invoke(opts: DriverInvokeOpts): Promise<DriverResult> {
    if (!opts.apiKey) throw new DriverError('PROVIDER_AUTH_FAIL', 'GEMINI_API_KEY is not set');

    const genai = new GoogleGenerativeAI(opts.apiKey);
    const model = genai.getGenerativeModel({
      model: opts.modelId,
      systemInstruction: opts.systemPrompt,
      tools: toGeminiTools(opts.tools) as never,
      toolConfig:
        opts.forceToolUse === 'ANY'
          ? { functionCallingConfig: { mode: 'ANY' } as never }
          : { functionCallingConfig: { mode: 'AUTO' } as never },
    });

    const start = Date.now();
    let raw: unknown;
    try {
      const r = await model.generateContent({
        contents: [{ role: 'user', parts: [{ text: opts.userPrompt }] }],
      });
      raw = r.response;
    } catch (e) {
      throw mapGeminiError(e);
    }

    const r = raw as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        cachedContentTokenCount?: number;
      };
    };
    const textPart = r.candidates?.[0]?.content?.parts?.find((p) => typeof p.text === 'string');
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
  if (status === 429) return new DriverError('PROVIDER_RATE_LIMIT', msg, e);
  if (status === 401 || status === 403) return new DriverError('PROVIDER_AUTH_FAIL', msg, e);
  if (typeof status === 'number' && status >= 500 && status < 600) {
    return new DriverError('PROVIDER_5XX', msg, e);
  }
  // Fall back to message-text matching for older SDK versions / non-fetch errors.
  if (/\b429\b/.test(msg) || /rate[ -]?limit/i.test(msg)) return new DriverError('PROVIDER_RATE_LIMIT', msg, e);
  if (/\b401\b|\b403\b|API key|permission/i.test(msg)) return new DriverError('PROVIDER_AUTH_FAIL', msg, e);
  if (/\b5\d\d\b/.test(msg)) return new DriverError('PROVIDER_5XX', msg, e);
  if (/abort|timeout/i.test(msg)) return new DriverError('PROVIDER_TIMEOUT', msg, e);
  return new DriverError('PROVIDER_5XX', msg, e);
}
