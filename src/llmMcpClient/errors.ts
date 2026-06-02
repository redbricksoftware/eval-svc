/**
 * Maps to spec §12.1 errorCode values. Drivers throw the right subclass and
 * the cell loop assigns errorCode + decides retry policy.
 */
export type DriverErrorCode =
  | 'PROVIDER_RATE_LIMIT'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_5XX'
  // L7: a non-429 4xx (e.g. 400 bad request, 404 model-not-found) — a client
  // error distinct from MODEL_TOOL_UNSUPPORTED and NOT retriable.
  | 'PROVIDER_BAD_REQUEST'
  | 'PROVIDER_AUTH_FAIL'
  | 'MODEL_TOOL_UNSUPPORTED'
  | 'NO_TOOL_CALL'
  | 'MCP_SESSION_LOST'
  | 'CONNECTION_REFUSED'
  | 'SSRF_BLOCKED';

export class DriverError extends Error {
  constructor(
    public readonly code: DriverErrorCode,
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'DriverError';
  }
}

/**
 * Maps an HTTP status code to a DriverErrorCode for the standard cases.
 * Returns null when the status doesn't fall into a recognized bucket — the
 * caller should fall back to provider-specific signals (timeout, message text).
 */
export function driverErrorCodeForStatus(
  status: number | undefined,
): DriverErrorCode | null {
  if (status === 429) return 'PROVIDER_RATE_LIMIT';
  if (status === 401 || status === 403) return 'PROVIDER_AUTH_FAIL';
  if (typeof status === 'number' && status >= 500 && status < 600)
    return 'PROVIDER_5XX';
  return null;
}
