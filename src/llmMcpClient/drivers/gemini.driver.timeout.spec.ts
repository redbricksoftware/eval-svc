import { jest } from '@jest/globals';

// Mock the @google/genai SDK so we control generateContent. H8: the new SDK
// natively honors config.abortSignal (it forwards it to fetch), so the driver
// dropped its bespoke Promise.race and relies on the composed
// AbortSignal.timeout(timeoutMs). The mock therefore models a real SDK call:
// it rejects with an AbortError when the (timeout) signal fires.
const generateContent =
  jest.fn<
    (params: { config?: { abortSignal?: AbortSignal } }) => Promise<unknown>
  >();

jest.unstable_mockModule('@google/genai', () => ({
  GoogleGenAI: jest.fn(() => ({ models: { generateContent } })),
}));

const { GeminiDriver } = await import('./gemini.driver.js');

describe('GeminiDriver timeout enforcement', () => {
  const baseOpts = {
    systemPrompt: 'sys',
    userPrompt: 'user',
    tools: [] as never[],
    modelId: 'gemini-2.5-pro',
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

  it('rejects with PROVIDER_TIMEOUT when the request is aborted by the wall-clock', async () => {
    // NB: real timers — AbortSignal.timeout() is NOT intercepted by jest fake
    // timers, so we use a genuinely short timeoutMs and let the composed signal
    // fire for real.
    const driver = new GeminiDriver();
    // Model a real SDK call: hang until the supplied abortSignal fires, then
    // reject like fetch does (an AbortError).
    generateContent.mockImplementation(
      (params) =>
        new Promise((_resolve, reject) => {
          const signal = params.config?.abortSignal;
          signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );

    await expect(
      driver.invoke({ ...baseOpts, timeoutMs: 20 }),
    ).rejects.toMatchObject({
      name: 'DriverError',
      code: 'PROVIDER_TIMEOUT',
    });
  });

  it('resolves normally when generateContent is fast', async () => {
    const driver = new GeminiDriver();
    generateContent.mockResolvedValue({
      candidates: [{ content: { parts: [{ text: 'hello' }] } }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 },
    });

    const result = await driver.invoke(baseOpts);
    expect(result.textContent).toBe('hello');
    expect(result.tokens).toMatchObject({ in: 3, out: 1 });
  });

  it('forwards a composed (caller + wall-clock) AbortSignal via config.abortSignal', async () => {
    const driver = new GeminiDriver();
    generateContent.mockResolvedValue({
      candidates: [{ content: { parts: [{ text: 'hi' }] } }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
    });

    await driver.invoke(baseOpts);
    // H6: the driver forwards a composed AbortSignal (not the caller signal by
    // identity) under config.abortSignal. Assert on the typed mock call args
    // (generateContent is a typed jest.fn, so calls[0][0] is
    // `{ config?: { abortSignal?: AbortSignal } }`) rather than nesting `any`-typed
    // asymmetric matchers.
    expect(generateContent).toHaveBeenCalledTimes(1);
    const forwarded = generateContent.mock.calls[0][0].config?.abortSignal;
    expect(forwarded).toBeInstanceOf(AbortSignal);
  });
});
