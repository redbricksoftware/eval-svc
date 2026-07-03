import { jest } from '@jest/globals';
import nock from 'nock';

/**
 * EVALSVC-SEC-001 / EVALSVC-SEC-002 regression coverage.
 *
 * SEC-002 (guard disabled outside production): pre-fix, `assertOllamaUrlSafe`
 * early-returned unless `NODE_ENV === 'production'`, so every test below that
 * asserts a rejection while `NODE_ENV` is NOT 'production' would have failed
 * against the pre-fix code (the guard would have silently allowed the URL).
 *
 * SEC-001 (resolve-then-fetch TOCTOU): pre-fix, the guard only validated the
 * hostname and then let `fetch()` re-resolve DNS independently — there was no
 * mechanism to prove the ACTUAL outbound connection targets the validated
 * address. The 'pins the actual connection' tests below fail against the
 * pre-fix code because it has no `fetchOllamaPinned` export at all (the old
 * call sites did `assertOllamaUrlSafe(url); fetch(url)` as two independent
 * steps) and, more importantly, would keep connecting to whatever the
 * hostname re-resolves to rather than the validated address.
 */
const lookupMock =
  jest.fn<
    (
      hostname: string,
      opts: { all: true },
    ) => Promise<Array<{ address: string; family: number }>>
  >();

jest.unstable_mockModule('node:dns/promises', () => ({
  lookup: lookupMock,
}));

const { assertOllamaUrlSafe, fetchOllamaPinned, OllamaSsrfBlockedError } =
  await import('./ollama-ssrf.guard.js');

describe('ollama-ssrf.guard', () => {
  const prevNodeEnv = process.env.NODE_ENV;

  beforeAll(() => nock.disableNetConnect());
  afterAll(() => {
    nock.enableNetConnect();
    process.env.NODE_ENV = prevNodeEnv;
  });
  afterEach(() => {
    nock.cleanAll();
    lookupMock.mockReset();
    process.env.NODE_ENV = prevNodeEnv;
  });

  describe('EVALSVC-SEC-002 — guard runs in every environment, not just production', () => {
    it.each(['development', 'test', undefined])(
      'rejects a public hostname resolving to a blocked metadata IP when NODE_ENV=%s',
      async (env) => {
        process.env.NODE_ENV = env;
        lookupMock.mockResolvedValue([
          { address: '169.254.169.254', family: 4 },
        ]);
        await expect(
          assertOllamaUrlSafe('http://attacker.example.com:11434'),
        ).rejects.toThrow(OllamaSsrfBlockedError);
      },
    );

    it('rejects a literal metadata IP when NODE_ENV=test (was prod-only pre-fix)', async () => {
      process.env.NODE_ENV = 'test';
      await expect(
        assertOllamaUrlSafe('http://169.254.169.254:11434'),
      ).rejects.toThrow(OllamaSsrfBlockedError);
    });

    it('still rejects a blocked IP in production (unchanged behavior)', async () => {
      process.env.NODE_ENV = 'production';
      await expect(
        assertOllamaUrlSafe('http://169.254.169.254:11434'),
      ).rejects.toThrow(OllamaSsrfBlockedError);
    });
  });

  describe('dev-loopback carve-out', () => {
    it('allows literal loopback (127.0.0.1) in test/development', async () => {
      process.env.NODE_ENV = 'test';
      await expect(
        assertOllamaUrlSafe('http://127.0.0.1:11434'),
      ).resolves.toBeUndefined();
    });

    it('allows a hostname resolving to loopback in test/development', async () => {
      process.env.NODE_ENV = 'development';
      lookupMock.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
      await expect(
        assertOllamaUrlSafe('http://localhost:11434'),
      ).resolves.toBeUndefined();
    });

    it('rejects loopback in production — the carve-out is dev-only', async () => {
      process.env.NODE_ENV = 'production';
      await expect(
        assertOllamaUrlSafe('http://127.0.0.1:11434'),
      ).rejects.toThrow(OllamaSsrfBlockedError);
    });

    it('rejects loopback in staging — the carve-out is dev-only', async () => {
      process.env.NODE_ENV = 'staging';
      await expect(
        assertOllamaUrlSafe('http://127.0.0.1:11434'),
      ).rejects.toThrow(OllamaSsrfBlockedError);
    });
  });

  describe('mixed DNS results (rebinding-shaped multi-A-record response)', () => {
    it('rejects the whole call when ANY resolved address is blocked, even if others are public', async () => {
      process.env.NODE_ENV = 'test';
      lookupMock.mockResolvedValue([
        { address: '203.0.113.50', family: 4 }, // public-looking (TEST-NET-3, treated as blocked by the shared blocklist)
        { address: '169.254.169.254', family: 4 }, // cloud metadata
      ]);
      await expect(
        assertOllamaUrlSafe('http://attacker.example.com:11434'),
      ).rejects.toThrow(OllamaSsrfBlockedError);
    });
  });

  describe('EVALSVC-SEC-001 — fetchOllamaPinned pins the actual connection', () => {
    it('connects to the validated resolved IP, not a second independent resolution of the hostname', async () => {
      process.env.NODE_ENV = 'test';
      // A genuinely public-looking address so this exercises the "pin" branch
      // (not the dev-loopback carve-out, which fetches the original URL as-is).
      lookupMock.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);

      const scope = nock('http://8.8.8.8:11434')
        .get('/api/tags')
        .reply(200, { models: [] });

      const res = await fetchOllamaPinned(
        'http://ollama.example.com:11434',
        '/api/tags',
      );

      expect(res.status).toBe(200);
      expect(scope.isDone()).toBe(true);
    });

    it('preserves the original Host header on the pinned request', async () => {
      process.env.NODE_ENV = 'test';
      lookupMock.mockResolvedValue([{ address: '8.8.8.8', family: 4 }]);

      let capturedHost: string | undefined;
      nock('http://8.8.8.8:11434')
        .get('/api/tags')
        .reply(function reply() {
          capturedHost = this.req.headers.host as string | undefined;
          return [200, { models: [] }];
        });

      await fetchOllamaPinned('http://ollama.example.com:11434', '/api/tags');

      expect(capturedHost).toBe('ollama.example.com:11434');
    });

    it('does not pin (fetches the original URL) for the dev-loopback carve-out, keeping localhost fixtures matching', async () => {
      process.env.NODE_ENV = 'test';
      lookupMock.mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);

      const scope = nock('http://localhost:11434')
        .get('/api/tags')
        .reply(200, { models: [] });

      const res = await fetchOllamaPinned(
        'http://localhost:11434',
        '/api/tags',
      );

      expect(res.status).toBe(200);
      expect(scope.isDone()).toBe(true);
    });

    it('rejects before ever fetching when the resolved address is blocked', async () => {
      process.env.NODE_ENV = 'test';
      lookupMock.mockResolvedValue([
        { address: '169.254.169.254', family: 4 },
      ]);
      // No nock interceptor registered — a fetch attempt would throw
      // "Nock: Disallowed net connect", proving the guard rejects first.
      await expect(
        fetchOllamaPinned('http://attacker.example.com:11434', '/api/tags'),
      ).rejects.toThrow(OllamaSsrfBlockedError);
    });
  });
});
