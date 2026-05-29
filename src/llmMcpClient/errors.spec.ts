import { driverErrorCodeForStatus } from './errors.js';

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
