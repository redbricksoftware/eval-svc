/**
 * Catalog↔cost-rates consistency test (eval-svc-1).
 *
 * Every model the static catalog advertises must have a resolvable rate in
 * COST_RATES. Without this check the two tables can drift and the dry-run
 * guard silently 400s for any un-priced model.
 *
 * When token-svc IS configured it overrides the static fallback lists, so the
 * test covers only the static-fallback path (the one that operates without an
 * external service). Ollama is local and free — rateFor(OLLAMA, *) always
 * returns the zero-rate, so no Ollama model can be missing.
 */
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { rateFor } from './cost-rates.js';

// Mirror of catalog.service.ts STATIC_*_MODELS (providers where rateFor must
// never return null, because the dry-run guard is fail-closed for non-Ollama).
const STATIC_ANTHROPIC_MODELS = [
  'claude-opus-4-7',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
];
const STATIC_OPENAI_MODELS = ['gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo'];
const STATIC_GEMINI_MODELS = [
  'gemini-2.0-flash',
  'gemini-1.5-pro',
  'gemini-1.5-flash',
];

describe('cost-rates catalog consistency (eval-svc-1)', () => {
  const cases: Array<[EvalProviderENUM, string]> = [
    ...STATIC_ANTHROPIC_MODELS.map(
      (m) => [EvalProviderENUM.ANTHROPIC, m] as [EvalProviderENUM, string],
    ),
    ...STATIC_OPENAI_MODELS.map(
      (m) => [EvalProviderENUM.OPENAI, m] as [EvalProviderENUM, string],
    ),
    ...STATIC_GEMINI_MODELS.map(
      (m) => [EvalProviderENUM.GEMINI, m] as [EvalProviderENUM, string],
    ),
  ];

  it.each(cases)(
    'rateFor(%s, %s) is not null — model is priced and the dry-run guard will not 400',
    (provider, modelId) => {
      const rate = rateFor(provider, modelId);
      expect(rate).not.toBeNull();
    },
  );
});
