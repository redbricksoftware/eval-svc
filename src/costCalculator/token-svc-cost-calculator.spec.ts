import { TokenSvcCostCalculator } from './token-svc-cost-calculator.js';
import type { TokenSvcRatesClient } from './token-svc-rates.client.js';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';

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
    // Distinct from the static table (claude-opus-5-6 = 4/20) so we can prove
    // the live value won.
    getRate.mockResolvedValue({ inUsdPer1M: 20, outUsdPer1M: 80 });

    const cost = await calc.calculateCost({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      tokens: { in: 1_000_000, out: 1_000_000 },
    });

    expect(cost).toBe(100); // 20 + 80, not the static 4 + 20 = 24
  });

  it('falls back to the static table when token-svc does not price the model', async () => {
    getRate.mockResolvedValue(null);

    const cost = await calc.calculateCost({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6', // present in the static table (4/20)
      tokens: { in: 1_000_000, out: 1_000_000 },
    });

    expect(cost).toBe(24);
  });

  it('returns null (fail-closed) when neither live nor static has a rate', async () => {
    getRate.mockResolvedValue(null);

    const cost = await calc.calculateCost({
      provider: EvalProviderENUM.OPENAI,
      // Use a model ID that is genuinely absent from COST_RATES (eval-svc-1 added
      // gpt-6-luna; use a clearly fictional slug so the test stays stable).
      modelId: 'gpt-99-unknown-model',
      tokens: { in: 1000, out: 1000 },
    });

    expect(cost).toBeNull();
  });

  it('OLLAMA is free ($0) when token-svc does not price it (static floor, never fail-closed)', async () => {
    getRate.mockResolvedValue(null); // token-svc has no price for this model

    const cost = await calc.calculateCost({
      provider: EvalProviderENUM.OLLAMA,
      modelId: 'qwen3:latest',
      tokens: { in: 5000, out: 5000 },
    });

    // rateFor(OLLAMA) returns an explicit $0 floor → free, NOT null.
    expect(cost).toBe(0);
    // token-svc IS consulted now (Ollama is priceable), unlike the old hardcoded
    // short-circuit.
    expect(getRate).toHaveBeenCalledWith(
      EvalProviderENUM.OLLAMA,
      'qwen3:latest',
    );
  });

  it('OLLAMA cost flows through when token-svc prices it (ops charging local compute)', async () => {
    getRate.mockResolvedValue({ inUsdPer1M: 2, outUsdPer1M: 2 });

    const cost = await calc.calculateCost({
      provider: EvalProviderENUM.OLLAMA,
      modelId: 'llama3.1:70b',
      tokens: { in: 1_000_000, out: 1_000_000 },
    });

    expect(cost).toBe(4); // 2 (in) + 2 (out), not free
  });

  it('estimateCost uses the live rate', async () => {
    getRate.mockResolvedValue({ inUsdPer1M: 15, outUsdPer1M: 75 });

    const estimate = await calc.estimateCost({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      promptChars: 4_000_000, // ÷4 = 1_000_000 input tokens
      expectedOutputTokens: 1_000_000,
    });

    expect(estimate).toBe(90); // 15 (in) + 75 (out)
  });
});
