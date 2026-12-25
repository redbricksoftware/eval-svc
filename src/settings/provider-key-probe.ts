import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import type { TestProviderKeyResultDTO } from '../dto/eval-settings.dto.js';
import {
  fetchOllamaPinned,
  OllamaSsrfBlockedError,
} from '../llmMcpClient/ollama-ssrf.guard.js';

const PROBE_TIMEOUT_MS = 10_000;
const MAX_ERROR_MESSAGE_LEN = 160;

function sanitizeMessage(raw: string, apiKey: string | null): string {
  let msg = raw.trim();
  if (apiKey && apiKey.length > 0) {
    msg = msg.split(apiKey).join('[REDACTED]');
  }
  if (msg.length > MAX_ERROR_MESSAGE_LEN) {
    msg = `${msg.slice(0, MAX_ERROR_MESSAGE_LEN - 1)}…`;
  }
  return msg;
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'TimeoutError' || name === 'AbortError';
}

function friendlyStatusMessage(status: number): string {
  switch (status) {
    case 401:
      return 'Invalid API key (HTTP 401)';
    case 402:
      return 'Insufficient credits or billing required (HTTP 402)';
    case 403:
      return 'Access denied (HTTP 403)';
    case 429:
      return 'Rate limited (HTTP 429)';
    default:
      return `Provider returned HTTP ${status}`;
  }
}

async function readErrorMessage(
  res: Response,
  apiKey: string | null,
): Promise<string> {
  const fallback = friendlyStatusMessage(res.status);
  try {
    const body = (await res.json()) as {
      error?: { message?: unknown };
      message?: unknown;
    } | null;
    const candidate =
      typeof body?.error?.message === 'string'
        ? body.error.message
        : typeof body?.message === 'string'
          ? body.message
          : null;
    if (!candidate) return fallback;
    const cleaned = sanitizeMessage(candidate, apiKey);
    return cleaned.length > 0 ? `${cleaned} (HTTP ${res.status})` : fallback;
  } catch {
    return fallback;
  }
}

function buildCloudProbeRequest(
  provider: EvalProviderENUM,
  apiKey: string,
): { url: string; headers: Record<string, string> } {
  switch (provider) {
    case EvalProviderENUM.ANTHROPIC:
      return {
        url: 'https://api.anthropic.com/v1/models?limit=1',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
      };
    case EvalProviderENUM.OPENAI:
      return {
        url: 'https://api.openai.com/v1/models',
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      };
    case EvalProviderENUM.GEMINI:
      // Header auth only — never pass the key in a query string.
      return {
        url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
        headers: {
          'x-goog-api-key': apiKey,
        },
      };
    default:
      throw new Error(`Unsupported cloud provider: ${provider}`);
  }
}

export async function probeProviderConnection(opts: {
  provider: EvalProviderENUM;
  apiKey: string | null;
  ollamaBaseUrl: string | null;
}): Promise<TestProviderKeyResultDTO> {
  const { provider, apiKey, ollamaBaseUrl } = opts;
  const start = Date.now();

  if (provider === EvalProviderENUM.OLLAMA) {
    if (!ollamaBaseUrl) {
      return {
        provider,
        ok: false,
        latencyMs: 0,
        message: 'No Ollama base URL configured.',
      };
    }
    try {
      const res = await fetchOllamaPinned(ollamaBaseUrl, '/api/tags', {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - start;
      if (!res.ok) {
        return {
          provider,
          ok: false,
          latencyMs,
          message: `Ollama returned HTTP ${res.status}`,
        };
      }
      const data = (await res.json().catch(() => null)) as {
        models?: unknown;
      } | null;
      const count = Array.isArray(data?.models) ? data.models.length : 0;
      return {
        provider,
        ok: true,
        latencyMs,
        message:
          count === 1
            ? 'Connected (1 model available)'
            : `Connected (${count} models available)`,
      };
    } catch (e) {
      const latencyMs = Date.now() - start;
      if (e instanceof OllamaSsrfBlockedError) {
        return { provider, ok: false, latencyMs, message: e.message };
      }
      if (isTimeoutError(e)) {
        return {
          provider,
          ok: false,
          latencyMs,
          message: 'Connection timed out',
        };
      }
      const msg = e instanceof Error ? e.message : 'Connection failed';
      return {
        provider,
        ok: false,
        latencyMs,
        message: sanitizeMessage(msg, null) || 'Connection failed',
      };
    }
  }

  if (!apiKey) {
    return {
      provider,
      ok: false,
      latencyMs: 0,
      message: 'No API key configured.',
    };
  }

  const req = buildCloudProbeRequest(provider, apiKey);
  try {
    const res = await fetch(req.url, {
      method: 'GET',
      headers: req.headers,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - start;
    if (res.ok) {
      return {
        provider,
        ok: true,
        latencyMs,
        message: 'API key is valid',
      };
    }
    return {
      provider,
      ok: false,
      latencyMs,
      message: await readErrorMessage(res, apiKey),
    };
  } catch (e) {
    const latencyMs = Date.now() - start;
    if (isTimeoutError(e)) {
      return {
        provider,
        ok: false,
        latencyMs,
        message: 'Connection timed out',
      };
    }
    const msg = e instanceof Error ? e.message : 'Connection failed';
    return {
      provider,
      ok: false,
      latencyMs,
      message: sanitizeMessage(msg, apiKey) || 'Connection failed',
    };
  }
}
