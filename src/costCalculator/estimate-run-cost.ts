import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { DryRunCostGuard } from './dry-run-cost-guard.js';

/**
 * Minimal shape of a test case needed to estimate run cost. Kept structural so
 * both the TestCaseDTO and a run's testCaseSnapshot satisfy it.
 */
export interface EstimableTestCase {
  systemPrompt?: string | null;
  userPrompt?: string | null;
  inputData?: string | null;
}

export interface EstimableModel {
  provider: EvalProviderENUM;
  modelId: string;
}

/**
 * The prompt character budget a single cell will send. Combines the three
 * prompt fields; an over-estimate is fine — the guard's job is to refuse
 * runaways, not to be exact (cost-rates upper-bound on purpose).
 */
export function promptCharsFor(tc: EstimableTestCase): number {
  return (
    (tc.systemPrompt?.length ?? 0) +
    (tc.userPrompt?.length ?? 0) +
    (tc.inputData?.length ?? 0)
  );
}

/**
 * Assert that no single model in the run would exceed the configured hard
 * ceiling. Runs the DryRunCostGuard per model so one expensive model in an
 * otherwise-cheap set still trips the guard. Unknown rates are skipped by the
 * guard (it logs and returns), matching the per-cell COST_CALC_UNAVAILABLE path.
 */
export async function assertRunWithinCeiling(
  guard: DryRunCostGuard,
  tc: EstimableTestCase,
  models: readonly EstimableModel[],
): Promise<void> {
  const promptChars = promptCharsFor(tc);
  for (const model of models) {
    await guard.assertEstimateUnderCeiling({
      provider: model.provider,
      modelId: model.modelId,
      promptChars,
    });
  }
}
