import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-sdk/types';
import {
  DryRunCostGuard,
  DryRunCostGuardError,
  UnknownModelRateError,
} from './dry-run-cost-guard.js';
import {
  assertRunWithinCeiling,
  IMAGE_INPUT_TOKENS_ALLOWANCE,
  judgeFor,
} from './estimate-run-cost.js';
import {
  LocalCostCalculator,
  MAX_OUTPUT_TOKENS,
} from './local-cost-calculator.js';

describe('assertRunWithinCeiling', () => {
  const MODEL = {
    provider: EvalProviderENUM.OPENAI,
    modelId: 'gpt-6-luna', // 0.5 USD per 1M output tokens
  };
  // The judge: 10 USD per 1M output tokens.
  function run(
    ceilingUsd: number,
    testCase: Parameters<typeof assertRunWithinCeiling>[1],
    judgeModelId = 'claude-sonnet-5-6',
  ) {
    const getDTO = jest.fn().mockResolvedValue({
      judgeModelProvider: EvalProviderENUM.ANTHROPIC,
      judgeModelId,
    });
    const done = judgeFor(testCase, { getDTO }).then((judge) =>
      assertRunWithinCeiling(
        new DryRunCostGuard(new LocalCostCalculator(), ceilingUsd),
        testCase,
        [MODEL],
        judge,
      ),
    );
    return { done, getDTO };
  }
  const JUDGE_OUTPUT_USD = (MAX_OUTPUT_TOKENS / 1_000_000) * 10;

  it.each([
    EvalTypeENUM.RUBRIC,
    EvalTypeENUM.TEXT_CLOSE,
    EvalTypeENUM.JSON_REQUIRED_CLOSE,
    EvalTypeENUM.JSON_EXACT_SHAPE_CLOSE,
  ])('counts the judge of a %s case (eval-svc-002-02)', async (evalType) => {
    await expect(run(JUDGE_OUTPUT_USD, { evalType }).done).rejects.toThrow(
      DryRunCostGuardError,
    );
    await expect(run(1, { evalType }).done).resolves.toBeUndefined();
  });

  it('counts what the judge reads', async () => {
    const small = { evalType: EvalTypeENUM.TEXT_CLOSE };
    await expect(run(1, small).done).resolves.toBeUndefined();
    await expect(
      run(1, { ...small, expectedText: 'x'.repeat(4_000_000) }).done,
    ).rejects.toThrow(DryRunCostGuardError);
  });

  it('does not count a judge that is not asked', async () => {
    const { done, getDTO } = run(JUDGE_OUTPUT_USD, {
      evalType: EvalTypeENUM.JSON_EXACT,
    });
    await expect(done).resolves.toBeUndefined();
    expect(getDTO).not.toHaveBeenCalled();
  });

  it('refuses a judge without a known price', async () => {
    await expect(
      run(50, { evalType: EvalTypeENUM.RUBRIC }, 'claude-future-99').done,
    ).rejects.toThrow(UnknownModelRateError);
  });

  it('uses per-test-case judge override instead of default settings judge', async () => {
    const getDTO = jest.fn().mockResolvedValue({
      judgeModelProvider: EvalProviderENUM.ANTHROPIC,
      judgeModelId: 'claude-sonnet-5-6',
    });
    const resolved = await judgeFor(
      {
        evalType: EvalTypeENUM.JSON_REQUIRED_CLOSE,
        judgeModelProvider: EvalProviderENUM.GEMINI,
        judgeModelId: 'gemini-3.8-flash',
      },
      { getDTO },
    );
    expect(resolved).toEqual({
      provider: EvalProviderENUM.GEMINI,
      modelId: 'gemini-3.8-flash',
    });
    expect(getDTO).not.toHaveBeenCalled();
  });

  it('adds IMAGE_INPUT_TOKENS_ALLOWANCE per attachment to model estimate only', async () => {
    // gpt-6-luna: $0.1 / 1M input, $0.5 / 1M output.
    const outputUsd = (MAX_OUTPUT_TOKENS / 1_000_000) * 0.5;
    const threeImagesUsd =
      ((3 * IMAGE_INPUT_TOKENS_ALLOWANCE) / 1_000_000) * 0.1;

    // Ceiling sits right between text-only and 3-image estimate.
    const tightCeiling = outputUsd + threeImagesUsd / 2;
    await expect(
      run(tightCeiling, { evalType: EvalTypeENUM.JSON_EXACT }).done,
    ).resolves.toBeUndefined();

    await expect(
      run(tightCeiling, {
        evalType: EvalTypeENUM.JSON_EXACT,
        attachments: [{ id: '1' }, { id: '2' }, { id: '3' }],
      }).done,
    ).rejects.toThrow(DryRunCostGuardError);

    // Judge call must NOT receive extraInputTokens.
    const assertSpy = jest.fn().mockResolvedValue(undefined);
    await assertRunWithinCeiling(
      { assertEstimateUnderCeiling: assertSpy } as unknown as DryRunCostGuard,
      {
        evalType: EvalTypeENUM.RUBRIC,
        attachments: [{ id: '1' }, { id: '2' }],
      },
      [MODEL],
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-5-6' },
    );
    expect(assertSpy).toHaveBeenCalledTimes(1);
    const [modelCall, judgeCall] = assertSpy.mock.calls[0] as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(modelCall.extraInputTokens).toBe(2 * IMAGE_INPUT_TOKENS_ALLOWANCE);
    expect(judgeCall).not.toHaveProperty('extraInputTokens');
  });
});
