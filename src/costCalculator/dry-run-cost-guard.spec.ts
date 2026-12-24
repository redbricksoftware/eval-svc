import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import {
  DryRunCostGuard,
  DryRunCostGuardError,
  UnknownModelRateError,
} from './dry-run-cost-guard.js';
import { LocalCostCalculator } from './local-cost-calculator.js';

describe('DryRunCostGuard', () => {
  const calc = new LocalCostCalculator();

  it('passes when estimate is below ceiling', async () => {
    const guard = new DryRunCostGuard(calc, 1.0);
    await expect(
      guard.assertEstimateUnderCeiling({
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-sonnet-5-6',
        promptChars: 1000,
      }),
    ).resolves.toBeUndefined();
  });

  it('throws DryRunCostGuardError when estimate exceeds ceiling', async () => {
    const guard = new DryRunCostGuard(calc, 0.0001);
    await expect(
      guard.assertEstimateUnderCeiling({
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-opus-5-6',
        promptChars: 100_000,
      }),
    ).rejects.toBeInstanceOf(DryRunCostGuardError);
  });

  it('fails closed (rejects) for an unknown non-Ollama model rate (H12)', async () => {
    const guard = new DryRunCostGuard(calc, 0.0001);
    await expect(
      guard.assertEstimateUnderCeiling({
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-future-99',
        promptChars: 1,
      }),
    ).rejects.toBeInstanceOf(UnknownModelRateError);
  });

  it('Ollama always passes (explicitly free, cost is 0)', async () => {
    const guard = new DryRunCostGuard(calc, 0);
    await expect(
      guard.assertEstimateUnderCeiling({
        provider: EvalProviderENUM.OLLAMA,
        modelId: 'llama3.1:8b',
        promptChars: 999_999,
      }),
    ).resolves.toBeUndefined();
  });
});
