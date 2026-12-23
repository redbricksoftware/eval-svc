import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { EvalTypeENUM } from '@kineticflux/shared-dto/enums/eval-type.enum';
import { usesJudge } from '../evaluator/eval-type.util.js';
import type { EvalSettingsService } from '../settings/eval-settings.service.js';
import type { CostEstimateInput } from './cost-calculator.interface.js';
import { DryRunCostGuard } from './dry-run-cost-guard.js';
import { MAX_OUTPUT_TOKENS } from './local-cost-calculator.js';
import { CHARS_PER_TOKEN_HEURISTIC } from './rate-math.js';

/**
 * Minimal shape of a test case needed to estimate run cost. Kept structural so
 * both the TestCaseDTO and a run's testCaseSnapshot satisfy it.
 */
export interface EstimableTestCase {
  systemPrompt?: string | null;
  userPrompt?: string | null;
  inputData?: string | null;
  evalType?: EvalTypeENUM | null;
  expectedJson?: unknown;
  expectedText?: string | null;
  evalPrompt?: string | null;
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

/** Room for the text that frames a judge's prompt, which is about 2,000 long. */
const JUDGE_FRAMING_CHARS = 4_000;

/**
 * The judge's call for one cell, or none for a type graded by comparing. It
 * reads what is expected, the criteria and all that the model may answer.
 */
async function judgeCallFor(
  tc: EstimableTestCase,
  settings: Pick<EvalSettingsService, 'getDTO'>,
): Promise<CostEstimateInput[]> {
  if (!tc.evalType || !usesJudge(tc.evalType)) return [];
  const { judgeModelProvider, judgeModelId } = await settings.getDTO();
  return [
    {
      provider: judgeModelProvider,
      modelId: judgeModelId,
      promptChars:
        JUDGE_FRAMING_CHARS +
        (tc.evalPrompt?.length ?? 0) +
        (tc.expectedText?.length ?? 0) +
        (JSON.stringify(tc.expectedJson, null, 2)?.length ?? 0) +
        MAX_OUTPUT_TOKENS * CHARS_PER_TOKEN_HEURISTIC,
      expectedOutputTokens: MAX_OUTPUT_TOKENS,
    },
  ];
}

/**
 * Assert that no single cell of the run, its model and its judge together,
 * would exceed the configured hard ceiling (eval-svc-002-02). Runs the
 * DryRunCostGuard per model so one expensive model in an
 * otherwise-cheap set still trips the guard. A non-free model with an unknown
 * rate makes the guard fail closed (H12). Each estimate includes a worst-case
 * output-token budget so the estimate never under-counts (H13).
 */
export async function assertRunWithinCeiling(
  guard: DryRunCostGuard,
  tc: EstimableTestCase,
  models: readonly EstimableModel[],
  settings: Pick<EvalSettingsService, 'getDTO'>,
): Promise<void> {
  const promptChars = promptCharsFor(tc);
  const judgeCall = await judgeCallFor(tc, settings);
  for (const model of models) {
    await guard.assertEstimateUnderCeiling(
      {
        provider: model.provider,
        modelId: model.modelId,
        promptChars,
        expectedOutputTokens: MAX_OUTPUT_TOKENS,
      },
      ...judgeCall,
    );
  }
}
