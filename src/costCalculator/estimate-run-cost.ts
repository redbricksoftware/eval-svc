import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { usesJudge } from '../evaluator/eval-type.util.js';
import type { EvalSettingsService } from '../settings/eval-settings.service.js';
import type { CostEstimateInput } from './cost-calculator.interface.js';
import { DryRunCostGuard } from './dry-run-cost-guard.js';
import { MAX_OUTPUT_TOKENS } from './local-cost-calculator.js';
import { CHARS_PER_TOKEN_HEURISTIC } from './rate-math.js';

/** Conservative fixed input token allowance per attached image. */
export const IMAGE_INPUT_TOKENS_ALLOWANCE = 2_000;

/**
 * Minimal shape of a test case needed to estimate run cost. Kept structural so
 * both the TestCaseDTO and a run's testCaseSnapshot satisfy it.
 */
export interface EstimableTestCase {
  systemPrompt?: string | null;
  userPrompt?: string | null;
  inputData?: string | null;
  evalType?: EvalTypeENUM | null;
  judgeModelProvider?: EvalProviderENUM | null;
  judgeModelId?: string | null;
  expectedJson?: unknown;
  expectedText?: string | null;
  evalPrompt?: string | null;
  attachments?: ReadonlyArray<unknown> | null;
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
 * The judge that a run started now is graded by, or none for a type graded by
 * comparing. A run keeps it in its snapshot: it is the one that was priced, and
 * all cells of a run have the same (eval-svc-002-02).
 */
export async function judgeFor(
  { evalType, judgeModelProvider, judgeModelId }: EstimableTestCase,
  settings: Pick<EvalSettingsService, 'getDTO'>,
): Promise<EstimableModel | undefined> {
  if (!evalType || !usesJudge(evalType)) return undefined;
  const overrideModel = judgeModelId?.trim();
  if (judgeModelProvider && overrideModel) {
    return { provider: judgeModelProvider, modelId: overrideModel };
  }
  const defaults = await settings.getDTO();
  return {
    provider: defaults.judgeModelProvider,
    modelId: defaults.judgeModelId,
  };
}

/** Room for the text that frames a judge's prompt, which is about 2,000 long. */
const JUDGE_FRAMING_CHARS = 4_000;

/**
 * The judge's call for one cell. It reads what is expected, the criteria and all
 * that the model may answer.
 */
function judgeCallFor(
  tc: EstimableTestCase,
  judge: EstimableModel | undefined,
): CostEstimateInput[] {
  if (!judge) return [];
  return [
    {
      provider: judge.provider,
      modelId: judge.modelId,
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
 *
 * @param judge who grades the cells, see `judgeFor`.
 */
export async function assertRunWithinCeiling(
  guard: DryRunCostGuard,
  tc: EstimableTestCase,
  models: readonly EstimableModel[],
  judge: EstimableModel | undefined,
): Promise<void> {
  const promptChars = promptCharsFor(tc);
  const imageInputTokens =
    (Array.isArray(tc.attachments) ? tc.attachments.length : 0) *
    IMAGE_INPUT_TOKENS_ALLOWANCE;
  const judgeCall = judgeCallFor(tc, judge);
  for (const model of models) {
    await guard.assertEstimateUnderCeiling(
      {
        provider: model.provider,
        modelId: model.modelId,
        promptChars,
        expectedOutputTokens: MAX_OUTPUT_TOKENS,
        ...(imageInputTokens > 0 ? { extraInputTokens: imageInputTokens } : {}),
      },
      ...judgeCall,
    );
  }
}
