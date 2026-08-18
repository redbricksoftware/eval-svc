import { driverErrorCodeForStatus, isConnectionRefused } from './errors.js';

describe('driverErrorCodeForStatus', () => {
  it('maps 429 → PROVIDER_RATE_LIMIT', () => {
    expect(driverErrorCodeForStatus(429)).toBe('PROVIDER_RATE_LIMIT');
  });
  it('maps 401/403 → PROVIDER_AUTH_FAIL', () => {
    expect(driverErrorCodeForStatus(401)).toBe('PROVIDER_AUTH_FAIL');
    expect(driverErrorCodeForStatus(403)).toBe('PROVIDER_AUTH_FAIL');
  });
  it.each([500, 502, 503, 504, 599])('maps %d → PROVIDER_5XX', (s) => {
    expect(driverErrorCodeForStatus(s)).toBe('PROVIDER_5XX');
  });
  it('returns null for 200, 400, 404, 600, undefined', () => {
    expect(driverErrorCodeForStatus(200)).toBeNull();
    expect(driverErrorCodeForStatus(400)).toBeNull();
    expect(driverErrorCodeForStatus(404)).toBeNull();
    expect(driverErrorCodeForStatus(600)).toBeNull();
    expect(driverErrorCodeForStatus(undefined)).toBeNull();
  });
});

describe('isConnectionRefused (RW-POLISH-eval-2)', () => {
  it('detects a bare fetch()-style rejection — errno one level under .cause', () => {
    // ollama.driver.ts's shape: it catches the raw fetch() rejection directly.
    const e = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), {
        code: 'ECONNREFUSED',
      }),
    });
    expect(isConnectionRefused(e)).toBe(true);
  });

  it('detects an SDK-wrapped rejection — errno two levels under .cause', () => {
    // Anthropic/OpenAI shape: the SDK's APIConnectionError wraps the raw fetch
    // rejection under .cause, which itself wraps the errno under its own
    // .cause — one level deeper than the bare-fetch shape above.
    const fetchError = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
        code: 'ECONNREFUSED',
      }),
    });
    const apiConnectionError = Object.assign(new Error('Connection error.'), {
      cause: fetchError,
    });
    expect(isConnectionRefused(apiConnectionError)).toBe(true);
  });

  it('detects the errno directly on the top-level error', () => {
    expect(isConnectionRefused({ code: 'ECONNREFUSED' })).toBe(true);
  });

  it('returns false when no level in the cause chain carries ECONNREFUSED', () => {
    expect(isConnectionRefused(new Error('unrelated'))).toBe(false);
    expect(isConnectionRefused({ code: 'ETIMEDOUT' })).toBe(false);
    expect(
      isConnectionRefused(
        Object.assign(new Error('timeout'), {
          cause: { code: 'ETIMEDOUT' },
        }),
      ),
    ).toBe(false);
  });

  it('returns false for null/undefined/primitive input without throwing', () => {
    expect(isConnectionRefused(undefined)).toBe(false);
    expect(isConnectionRefused(null)).toBe(false);
    expect(isConnectionRefused('some string')).toBe(false);
  });

  it('does not walk past maxDepth', () => {
    // Four levels deep — beyond the default maxDepth of 3 — must not match.
    const e = { cause: { cause: { cause: { code: 'ECONNREFUSED' } } } };
    expect(isConnectionRefused(e)).toBe(false);
  });
});
