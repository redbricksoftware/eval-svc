import {
  CHARS_PER_TOKEN_HEURISTIC,
  costFromRate,
  estimateFromRate,
} from './rate-math.js';

describe('rate-math', () => {
  const rate = { inUsdPer1M: 5, outUsdPer1M: 20, cachedUsdPer1M: 0.5 };

  it('calculates exact input, output, and cached token costs', () => {
    expect(
      costFromRate(rate, { in: 1_000_000, out: 500_000, cached: 2_000_000 }),
    ).toBeCloseTo(16, 10);
    expect(
      costFromRate(
        { inUsdPer1M: 5, outUsdPer1M: 10 },
        { in: 100_000, out: 200_000, cached: 500_000 },
      ),
    ).toBeCloseTo(2.5, 10);
    expect(costFromRate(rate, { in: 0, out: 0 })).toBe(0);
  });

  it('estimates worst-case cost using ceiling char-to-token heuristic plus extra input tokens', () => {
    const promptChars = CHARS_PER_TOKEN_HEURISTIC * 100 + 1; // 101 input tokens
    const est = estimateFromRate(rate, promptChars, 1_000, 99); // 200 input tokens total
    expect(est).toBeCloseTo(
      (200 / 1_000_000) * 5 + (1_000 / 1_000_000) * 20,
      10,
    );
  });
});
