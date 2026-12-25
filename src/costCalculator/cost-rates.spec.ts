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
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import {
  STATIC_ANTHROPIC_MODELS,
  STATIC_GEMINI_MODELS,
  STATIC_OPENAI_MODELS,
} from '../catalog/catalog.service.js';
import { COST_RATES, rateFor } from './cost-rates.js';

describe('cost-rates catalog consistency (eval-svc-1)', () => {
  const cases: Array<[EvalProviderENUM, string]> = [
    ...STATIC_ANTHROPIC_MODELS.map(
      ({ modelId: m }) =>
        [EvalProviderENUM.ANTHROPIC, m] as [EvalProviderENUM, string],
    ),
    ...STATIC_OPENAI_MODELS.map(
      ({ modelId: m }) =>
        [EvalProviderENUM.OPENAI, m] as [EvalProviderENUM, string],
    ),
    ...STATIC_GEMINI_MODELS.map(
      ({ modelId: m }) =>
        [EvalProviderENUM.GEMINI, m] as [EvalProviderENUM, string],
    ),
  ];

  it.each(cases)(
    'rateFor(%s, %s) is not null — model is priced and the dry-run guard will not 400',
    (provider, modelId) => {
      const rate = rateFor(provider, modelId);
      expect(rate).not.toBeNull();
    },
  );

  it('prices no model that the catalog does not offer', () => {
    const priced = Object.values(COST_RATES).flatMap((r) => Object.keys(r));
    expect(priced.sort()).toEqual(cases.map(([, modelId]) => modelId).sort());
  });

  it('offers exactly the current Claude and GPT models', () => {
    expect(STATIC_ANTHROPIC_MODELS.map((m) => m.modelId)).toEqual([
      'claude-fable-5-2',
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'claude-haiku-5-5',
      'claude-sonnet-4-20250514',
    ]);
    expect(STATIC_OPENAI_MODELS.map((m) => m.modelId)).toEqual([
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'gpt-6.1-terra',
      'gpt-6-luna',
      'gpt-4.1',
      'gpt-4o-mini',
    ]);
  });
});
