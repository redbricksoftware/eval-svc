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
 * This is an EXPLICIT, MAINTAINED capability list — update it as new model
 * families ship. Doc sources per provider are cited inline below. `ollama`
 * (local) and `mock` never omit.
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

/**
 * Anthropic REMOVED `temperature`/`top_p`/`top_k` on Claude Opus 4.7 and later,
 * Opus 5, Sonnet 5, and Fable/Mythos 5 — sending ANY value returns a 400
 * (source: Anthropic model docs / migration guide, "Sampling parameters
 * removed"; Thinking & Effort table — Fable 5 / Opus 5 / Opus 4.8 / 4.7 /
 * Sonnet 5 = "Removed — 400", Opus 4.6 / Sonnet 4.6 and earlier = "Allowed").
 * Opus 4.6 / 4.5 / 4.1 / 4.0, all Sonnet 4.x, all Haiku, and Claude 3.x still
 * accept them.
 */
function anthropicOmitsSamplingParams(modelId: string): boolean {
  const id = modelId.toLowerCase().replace(/^anthropic\./, '');
  // The "5" flagship line (fable/mythos) always rejects.
  if (id.includes('fable') || id.includes('mythos')) return true;
  // `claude-<family>-<major>[-<minor>]` — the modern ID scheme. (Claude 3.x
  // uses `claude-3-<family>-...`, which this pattern deliberately does not
  // match → treated as accepting, which is correct.)
  const m = id.match(/claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?/);
  if (!m) return false;
  const family = m[1];
  const major = Number(m[2]);
  const minor = m[3] !== undefined ? Number(m[3]) : 0;
  if (family === 'haiku') return false; // no Haiku rejects sampling params
  if (family === 'opus') {
    // Opus 5+ reject; Opus 4.7 / 4.8 reject; Opus 4.6 and below accept.
    if (major >= 5) return true;
    return major === 4 && minor >= 7;
  }
  // Sonnet 5+ reject; Sonnet 4.6 / 4.5 / 4.0 accept.
  return family === 'sonnet' && major >= 5;
}

/**
 * OpenAI reasoning models reject a non-default `temperature` (only the default,
 * temperature=1, is accepted) — the o-series (o1/o3/o4…) and the GPT-5 reasoning
 * family use `reasoning.effort` for control, not sampling (source: OpenAI
 * reasoning-models guide / Responses API reference). The non-reasoning
 * `gpt-5-chat*` variant DOES accept temperature. Chat models (gpt-4o, gpt-4.1,
 * gpt-3.5) accept it.
 */
function openaiOmitsSamplingParams(modelId: string): boolean {
  const id = modelId.toLowerCase();
  // gpt-5-chat* / gpt-5.1-chat* are the non-reasoning GPT-5 variants.
  if (/^gpt-5(\.\d+)?-chat/.test(id)) return false;
  // o-series reasoning models: o1, o3, o4, o5, plus -mini/-pro suffixes.
  if (/^o\d/.test(id)) return true;
  // GPT-5 reasoning family: gpt-5, gpt-5-mini, gpt-5-nano, gpt-5.x.
  return id.startsWith('gpt-5');
}

/**
 * Gemini: `temperature`/`top_p`/`top_k` are DEPRECATED across the model suite
 * and return a 400 on the latest models — Gemini 3.x errors on them, and the
 * 2.5 thinking models (2.5 Flash/Pro) are reasoning-optimized for the default
 * sampling and should not be sent explicit values (source: Gemini API docs,
 * "Remove deprecated sampling parameters" / "Parameter updates and best
 * practices in Gemini 3.x" / changelog "Deprecated parameters"). Gemini 2.0 and
 * 1.5 still accept them.
 */
function geminiOmitsSamplingParams(modelId: string): boolean {
  const id = modelId.toLowerCase();
  const m = id.match(/gemini-(\d+)(?:\.(\d+))?/);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = m[2] !== undefined ? Number(m[2]) : 0;
  if (major >= 3) return true; // Gemini 3.x: deprecated → 400
  return major === 2 && minor >= 5; // 2.5 thinking models
}
