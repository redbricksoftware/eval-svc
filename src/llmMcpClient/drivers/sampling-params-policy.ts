import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';

/**
 * Whether a provider/model rejects (or deprecates-with-400) the sampling
 * parameters `temperature` / `top_p` / `top_k`, so a driver must OMIT them from
 * the request. Thinking/reasoning-capable models lock sampling to their tuned
 * defaults and 400 on any explicit value — this currently 400s every judge run
 * on a current-gen Anthropic model, because the judge sets temperature=0 for
 * reproducibility (H10).
 *
 * Determinism on these models relies on the fixed system + prompt, not on
 * temperature.
 *
 * The rules compare versions, so a newer release is covered without an edit.
 * Doc sources per provider are cited inline below. `ollama` (local) and `mock`
 * never omit.
 */
export function omitsSamplingParams(
  provider: EvalProviderENUM,
  modelId: string,
): boolean {
  switch (provider) {
    case EvalProviderENUM.ANTHROPIC:
      return anthropicOmitsSamplingParams(modelId);
    case EvalProviderENUM.OPENAI:
      return openaiOmitsSamplingParams(modelId);
    case EvalProviderENUM.GEMINI:
      return geminiOmitsSamplingParams(modelId);
    default:
      return false;
  }
}

/** Claude family and version as `major * 100 + minor`; a date suffix is not a minor. */
function claudeVersion(
  modelId: string,
): { family: string; version: number } | null {
  const m = modelId
    .toLowerCase()
    .match(
      /claude-(opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?!\d)(?:-(\d{1,2})(?!\d))?/,
    );
  if (!m) return null;
  return { family: m[1], version: Number(m[2]) * 100 + Number(m[3] ?? 0) };
}

/**
 * Anthropic removed `temperature`/`top_p`/`top_k` from version 4.7 on in every
 * family: any value returns a 400 (source: Anthropic migration guide, "Sampling
 * parameters removed").
 */
function anthropicOmitsSamplingParams(modelId: string): boolean {
  return (claudeVersion(modelId)?.version ?? 0) >= 407;
}

/**
 * OpenAI reasoning models reject a non-default `temperature` — the o-series and
 * every GPT from 5 on steer through `reasoning.effort` instead (source: OpenAI
 * reasoning-models guide / Responses API reference).
 */
function openaiOmitsSamplingParams(modelId: string): boolean {
  const id = modelId.toLowerCase();
  if (/^o\d/.test(id)) return true;
  return Number(id.match(/^gpt-(\d+)(?![\da-z])/)?.[1] ?? 0) >= 5;
}

/**
 * Gemini: `temperature`/`top_p`/`top_k` are deprecated from Gemini 3 on, and
 * Gemini 4 and Helium ignore them (source: Gemini API docs, "Parameter updates
 * and best practices").
 */
function geminiOmitsSamplingParams(modelId: string): boolean {
  const id = modelId.toLowerCase();
  if (id.startsWith('gemini-helium')) return true;
  return Number(id.match(/gemini-(\d+)/)?.[1] ?? 0) >= 3;
}

/**
 * True when Claude returns a 400 for a `tool_choice` that forces a tool: Opus
 * and Sonnet from 5.5, Fable and Mythos from 5.1. Haiku still accepts one.
 */
export function rejectsForcedToolChoice(modelId: string): boolean {
  const claude = claudeVersion(modelId);
  if (!claude || claude.family === 'haiku') return false;
  const from =
    claude.family === 'fable' || claude.family === 'mythos' ? 501 : 505;
  return claude.version >= from;
}
