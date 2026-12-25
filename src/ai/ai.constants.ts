import { ServiceUnavailableException } from '@nestjs/common';
import type { LanguageModel } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

export const EVAL_AI_TEST_MODEL_OVERRIDE = Symbol(
  'EVAL_AI_TEST_MODEL_OVERRIDE',
);
export const JUDGE_TEST_MODEL_OVERRIDE = Symbol('JUDGE_TEST_MODEL_OVERRIDE');

export const EVAL_COPILOT_TOOL_NAMES = [
  'eval_list_test_cases',
  'eval_get_test_case',
  'eval_get_run',
  'eval_list_runs_for_test_case',
  'eval_list_run_cells',
  'eval_get_catalog',
] as const;

export function createUnconfiguredSentinelModel(): Exclude<
  LanguageModel,
  string
> {
  const err = () =>
    new ServiceUnavailableException(
      'No AI judge/copilot model is configured in EvalSettings.',
    );
  return new MockLanguageModelV4({
    provider: 'unconfigured',
    modelId: 'unconfigured',
    doGenerate: () => Promise.reject(err()),
    doStream: () => Promise.reject(err()),
  });
}
