import { EvalProviderENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-provider.enum';
import { DryRunCostGuard, DryRunCostGuardError } from './dry-run-cost-guard';
import { LocalCostCalculator } from './local-cost-calculator';

describe('DryRunCostGuard', () => {
  const calc = new LocalCostCalculator();

  it('passes when estimate is below ceiling', async () => {
    const guard = new DryRunCostGuard(calc, 1.0);
    await expect(
      guard.assertEstimateUnderCeiling({
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-sonnet-4-6',
        promptChars: 1000,
      }),
    ).resolves.toBeUndefined();
  });

  it('throws DryRunCostGuardError when estimate exceeds ceiling', async () => {
    const guard = new DryRunCostGuard(calc, 0.0001);
    await expect(
      guard.assertEstimateUnderCeiling({
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-opus-4-7',
        promptChars: 100_000,
      }),
    ).rejects.toBeInstanceOf(DryRunCostGuardError);
  });

  it('skips check (does not throw) when calculator returns null (unknown model)', async () => {
    const guard = new DryRunCostGuard(calc, 0.0001);
    await expect(
      guard.assertEstimateUnderCeiling({
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-future-99',
        promptChars: 1,
      }),
    ).resolves.toBeUndefined();
  });

  it('Ollama always passes (cost is 0)', async () => {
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
