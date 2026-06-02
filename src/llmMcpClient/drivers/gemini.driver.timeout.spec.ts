import { jest } from '@jest/globals';

// Mock the @google/generative-ai SDK so we control exactly when (and whether)
// generateContent resolves. This lets us assert that the driver enforces
// opts.timeoutMs via a Promise.race even when the SDK hangs forever.
const generateContent =
  jest.fn<(req: unknown, reqOpts?: unknown) => Promise<unknown>>();
const getGenerativeModel = jest.fn(() => ({ generateContent }));

jest.unstable_mockModule('@google/generative-ai', () => ({
  GoogleGenerativeAI: jest.fn(() => ({ getGenerativeModel })),
}));

const { GeminiDriver } = await import('./gemini.driver.js');

describe('GeminiDriver timeout enforcement', () => {
  const baseOpts = {
    systemPrompt: 'sys',
    userPrompt: 'user',
    tools: [] as never[],
    modelId: 'gemini-2-pro',
    timeoutMs: 5000,
    forceToolUse: 'AUTO' as const,
    abortSignal: new AbortController().signal,
    apiKey: 'test-key',
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('rejects with PROVIDER_TIMEOUT when generateContent never resolves', async () => {
    jest.useFakeTimers();
    const driver = new GeminiDriver();
    // SDK call that hangs forever.
    generateContent.mockReturnValue(new Promise(() => {}));

    const promise = driver.invoke(baseOpts);
    // Attach a catch synchronously so the rejection isn't unhandled.
    const settled = promise.then(
      () => ({ ok: true as const }),
      (e: unknown) => ({ ok: false as const, e }),
    );

    await jest.advanceTimersByTimeAsync(baseOpts.timeoutMs);

    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.e).toMatchObject({
        name: 'DriverError',
        code: 'PROVIDER_TIMEOUT',
      });
    }
  });

  it('resolves normally and clears the timer when generateContent is fast', async () => {
    jest.useFakeTimers();
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    const clearTimeoutSpy = jest.spyOn(global, 'clearTimeout');
    const driver = new GeminiDriver();
    generateContent.mockResolvedValue({
      response: {
        candidates: [{ content: { parts: [{ text: 'hello' }] } }],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 },
      },
    });

    const result = await driver.invoke(baseOpts);
    expect(result.textContent).toBe('hello');
    // The race timer must be cleared on the success path (no leaked timer).
    expect(clearTimeoutSpy).toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();
  });

  it('passes a composed abort signal through to generateContent requestOptions', async () => {
    const driver = new GeminiDriver();
    generateContent.mockResolvedValue({
      response: {
        candidates: [{ content: { parts: [{ text: 'hi' }] } }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      },
    });

    await driver.invoke(baseOpts);
    // H6: the driver now forwards a composed (caller + wall-clock) AbortSignal
    // via effectiveSignal, so it's no longer the caller signal by identity — it
    // must still be an AbortSignal instance.
    expect(generateContent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });
});
