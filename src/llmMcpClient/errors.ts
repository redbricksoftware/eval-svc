/**
 * Maps to spec §12.1 errorCode values. Drivers throw the right subclass and
 * the cell loop assigns errorCode + decides retry policy.
 */
export type DriverErrorCode =
  | 'PROVIDER_RATE_LIMIT'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_5XX'
  | 'PROVIDER_AUTH_FAIL'
  | 'MODEL_TOOL_UNSUPPORTED'
  | 'NO_TOOL_CALL'
  | 'MCP_SESSION_LOST';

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
