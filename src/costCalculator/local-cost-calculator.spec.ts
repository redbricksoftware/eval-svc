import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import {
  LocalCostCalculator,
  MAX_OUTPUT_TOKENS,
} from './local-cost-calculator.js';

describe('LocalCostCalculator', () => {
  const calc = new LocalCostCalculator();

  it('Ollama always returns 0 (local models, free)', async () => {
    const cost = await calc.calculateCost({
      provider: EvalProviderENUM.OLLAMA,
      modelId: 'llama3.1:8b',
      tokens: { in: 1000, out: 500 },
    });
    expect(cost).toBe(0);
  });

  it('Anthropic claude-opus calculates from per-1M rates', async () => {
    const cost = await calc.calculateCost({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-4-7',
      tokens: { in: 1_000_000, out: 1_000_000 },
    });
    expect(cost).toBeCloseTo(15 + 75, 6);
  });

  it('uses cached rate for cached tokens', async () => {
    const cost = await calc.calculateCost({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-4-7',
      tokens: { in: 0, out: 0, cached: 1_000_000 },
    });
    expect(cost).toBeCloseTo(1.5, 6);
  });

  it('returns null for unknown model', async () => {
    const cost = await calc.calculateCost({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-future-99',
      tokens: { in: 1, out: 1 },
    });
    expect(cost).toBeNull();
  });

  it('estimateCost converts chars-to-tokens at 1/4 ratio + adds expected output', async () => {
    const cost = await calc.estimateCost({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-sonnet-4-6',
      promptChars: 4000,
      expectedOutputTokens: 200,
    });
    // 4000/4 = 1000 input tokens × $3/1M = $0.003; 200 out × $15/1M = $0.003
    expect(cost).toBeCloseTo(0.003 + 0.003, 6);
  });

  it('estimateCost defaults output budget to MAX_OUTPUT_TOKENS (H13 — includes output)', async () => {
    // No expectedOutputTokens passed → uses MAX_OUTPUT_TOKENS (1024), not 256.
    const cost = await calc.estimateCost({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-sonnet-4-6',
      promptChars: 4000,
    });
    // 4000/4 = 1000 in × $3/1M = $0.003; 1024 out × $15/1M = $0.01536
    const expected =
      (1000 / 1_000_000) * 3 + (MAX_OUTPUT_TOKENS / 1_000_000) * 15;
    expect(cost).toBeCloseTo(expected, 6);
    expect(MAX_OUTPUT_TOKENS).toBe(1024);
  });

  it('estimateCost returns 0 for Ollama', async () => {
    const cost = await calc.estimateCost({
      provider: EvalProviderENUM.OLLAMA,
      modelId: 'llama',
      promptChars: 999_999,
    });
    expect(cost).toBe(0);
  });

  it('estimateCost returns null for unknown model', async () => {
    const cost = await calc.estimateCost({
      provider: EvalProviderENUM.OPENAI,
      modelId: 'gpt-future',
      promptChars: 100,
    });
    expect(cost).toBeNull();
  });
});
