import { TokenSvcCostCalculator } from './token-svc-cost-calculator.js';
import type { TokenSvcRatesClient } from './token-svc-rates.client.js';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';

describe('TokenSvcCostCalculator', () => {
  const getRate = jest.fn() as jest.MockedFunction<
    TokenSvcRatesClient['getRate']
  >;
  let calc: TokenSvcCostCalculator;

  beforeEach(() => {
    getRate.mockReset();
    calc = new TokenSvcCostCalculator({
      getRate,
    } as unknown as TokenSvcRatesClient);
  });

  it('uses the LIVE rate when token-svc prices the model', async () => {
    // Distinct from the static table (claude-opus-4-7 = 15/75) so we can prove
    // the live value won.
    getRate.mockResolvedValue({ inUsdPer1M: 20, outUsdPer1M: 80 });

    const cost = await calc.calculateCost({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-4-7',
      tokens: { in: 1_000_000, out: 1_000_000 },
    });

    expect(cost).toBe(100); // 20 + 80, not the static 15 + 75 = 90
  });

  it('falls back to the static table when token-svc does not price the model', async () => {
    getRate.mockResolvedValue(null);

    const cost = await calc.calculateCost({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-4-7', // present in the static table (15/75)
      tokens: { in: 1_000_000, out: 1_000_000 },
    });

    expect(cost).toBe(90);
  });

  it('returns null (fail-closed) when neither live nor static has a rate', async () => {
    getRate.mockResolvedValue(null);

    const cost = await calc.calculateCost({
      provider: EvalProviderENUM.OPENAI,
      modelId: 'gpt-4o-mini', // not in the static table
      tokens: { in: 1000, out: 1000 },
    });

    expect(cost).toBeNull();
  });

  it('returns 0 for OLLAMA without consulting token-svc', async () => {
    const cost = await calc.calculateCost({
      provider: EvalProviderENUM.OLLAMA,
      modelId: 'qwen3:latest',
      tokens: { in: 5000, out: 5000 },
    });

    expect(cost).toBe(0);
    expect(getRate).not.toHaveBeenCalled();
  });

  it('estimateCost uses the live rate', async () => {
    getRate.mockResolvedValue({ inUsdPer1M: 15, outUsdPer1M: 75 });

    const estimate = await calc.estimateCost({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-4-7',
      promptChars: 4_000_000, // ÷4 = 1_000_000 input tokens
      expectedOutputTokens: 1_000_000,
    });

    expect(estimate).toBe(90); // 15 (in) + 75 (out)
  });
});
