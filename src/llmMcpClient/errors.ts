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
  // ollamadriver-1-2: the provider answered 2xx but the body is not the JSON
  // envelope the API promises (an HTML error page injected by a reverse proxy,
  // a truncated/empty body). NOT retriable — retrying a malformed 200 re-runs a
  // condition that does not clear on its own, and it must not be laundered into
  // PROVIDER_5XX (which IS retriable) just because the parse blew up.
  | 'PROVIDER_INVALID_RESPONSE'
  // ollamadriver-1-3: the CALLER's own abort signal fired — a deliberate
  // cancellation, not a provider fault. NOT retriable (re-dispatching work the
  // caller just cancelled is never right). Distinct from PROVIDER_TIMEOUT, which
  // means the wall clock expired while the provider was still thinking.
  | 'CANCELLED'
  | 'MODEL_TOOL_UNSUPPORTED'
  | 'NO_TOOL_CALL'
  | 'MCP_SESSION_LOST'
  | 'CONNECTION_REFUSED'
  | 'SSRF_BLOCKED';

/**
 * Errors after which the same call may succeed (spec §13.1). PROVIDER_AUTH_FAIL
 * is none of them: it short-circuits the slice instead.
 */
const RETRIABLE_CODES: ReadonlySet<DriverErrorCode> = new Set<DriverErrorCode>([
  'PROVIDER_RATE_LIMIT',
  'PROVIDER_TIMEOUT',
  'PROVIDER_5XX',
  'CONNECTION_REFUSED',
  'MCP_SESSION_LOST',
]);

export const isRetriable = (e: unknown): boolean =>
  e instanceof DriverError && RETRIABLE_CODES.has(e.code);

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

/**
 * True when `e` (or a `.cause` up to `maxDepth` levels deep) carries a Node
 * errno `code === 'ECONNREFUSED'`. A bare `fetch()` rejection (ollama.driver.ts
 * calls fetch directly) puts the errno one level down, at `e.cause.code`. The
 * Anthropic/OpenAI SDKs wrap that same fetch rejection in their own
 * `APIConnectionError` before rethrowing (`new APIConnectionError({ cause:
 * fetchError })`), pushing the errno one level further to
 * `e.cause.cause.code` — hence the walk instead of a single fixed-depth check.
 * Without this, "provider host unreachable" surfaces as an opaque PROVIDER_5XX
 * (still retriable, but the wrong observability bucket — see ollama.driver.ts,
 * the original CONNECTION_REFUSED source of truth this generalizes).
 */
export function isConnectionRefused(e: unknown, maxDepth = 3): boolean {
  let cur: unknown = e;
  for (let i = 0; i < maxDepth && cur; i++) {
    if ((cur as { code?: string }).code === 'ECONNREFUSED') return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}
