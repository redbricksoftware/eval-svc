import nock from 'nock';
import { AnthropicDriver } from './anthropic.driver.js';
import { OpenAIDriver } from './openai.driver.js';
import { OllamaDriver } from './ollama.driver.js';
import { DriverError } from '../errors.js';
import type { DriverInvokeOpts } from '../types.js';

/**
 * L8: a driver error must never carry the API key into anything we log or
 * persist. Drivers stash the raw SDK error as `DriverError.cause`, and some SDK
 * errors attach the outbound request (incl. the `Authorization` header) to that
 * cause. The cell loop / worker persist only `error.message`, and operators see
 * `String(error)` — assert neither contains the secret. A distinctive key makes
 * an accidental echo unmistakable.
 */
const SECRET_KEY = 'sk-LEAKCANARY-0123456789abcdef0123456789abcdef';

const baseOpts: Omit<DriverInvokeOpts, 'apiKey' | 'baseUrl'> = {
  systemPrompt: 'sys',
  userPrompt: 'user',
  tools: [
    {
      name: 'create_invoice',
      description: 'd',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
  modelId: 'test-model',
  timeoutMs: 5000,
  forceToolUse: 'ANY',
  abortSignal: new AbortController().signal,
};

/** Assert the secret appears nowhere a human or the DB would ever see. */
function assertNoKeyLeak(err: unknown): void {
  expect(err).toBeInstanceOf(DriverError);
  const e = err as DriverError;
  // 1. The persisted errorMessage (worker/cellLoop use `e.message`).
  expect(e.message).not.toContain(SECRET_KEY);
  // 2. The default string coercion an operator/log would print.
  expect(String(e)).not.toContain(SECRET_KEY);
  expect(`${e}`).not.toContain(SECRET_KEY);
}

describe('drivers never leak the API key into persisted/stringified errors (L8)', () => {
  beforeAll(() => nock.disableNetConnect());
  afterAll(() => nock.enableNetConnect());
  afterEach(() => nock.cleanAll());

  it('Anthropic 500 error', async () => {
    nock('https://api.anthropic.com')
      .post('/v1/messages')
      .reply(500, { error: { message: 'upstream boom' } });
    try {
      await new AnthropicDriver().invoke({ ...baseOpts, apiKey: SECRET_KEY });
      throw new Error('expected throw');
    } catch (e) {
      assertNoKeyLeak(e);
    }
  });

  it('OpenAI 500 error', async () => {
    nock('https://api.openai.com')
      .post('/v1/responses')
      .reply(500, { error: { message: 'upstream boom' } });
    try {
      await new OpenAIDriver().invoke({ ...baseOpts, apiKey: SECRET_KEY });
      throw new Error('expected throw');
    } catch (e) {
      assertNoKeyLeak(e);
    }
  });

  it('OpenAI 401 auth error', async () => {
    nock('https://api.openai.com')
      .post('/v1/responses')
      .reply(401, { error: { message: 'bad key' } });
    try {
      await new OpenAIDriver().invoke({ ...baseOpts, apiKey: SECRET_KEY });
      throw new Error('expected throw');
    } catch (e) {
      assertNoKeyLeak(e);
    }
  });

  it('Ollama 500 error (body included, key absent)', async () => {
    nock('http://localhost:11434')
      .post('/v1/chat/completions')
      .reply(500, { error: 'down' });
    try {
      // Ollama uses baseUrl, not apiKey; pass the canary as the key anyway to
      // prove it never reaches the surfaced error.
      await new OllamaDriver().invoke({
        ...baseOpts,
        apiKey: SECRET_KEY,
        baseUrl: 'http://localhost:11434',
      });
      throw new Error('expected throw');
    } catch (e) {
      assertNoKeyLeak(e);
    }
  });
});
