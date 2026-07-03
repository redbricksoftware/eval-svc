/**
 * Last-gasp process-level guards.
 *
 * A stray unhandled rejection — e.g. an OTLP exporter promise that escapes the
 * OTEL SDK's own handling — would otherwise crash Node with a raw multi-line
 * trace (Node >= 15 default). Funnel unhandledRejection AND uncaughtException
 * through a single one-line log, then exit non-zero so the orchestrator restarts
 * cleanly. Uses console directly, on purpose: eval-svc does not adopt a
 * structured/redacting logger (unlike svc/token-svc/sse-gateway's
 * @kineticflux/logger — EVALSVC-QUAL-003/XUX-003), and during a fatal crash
 * even a structured logger's transport may already be gone, so plain console
 * is the right choice regardless.
 *
 * `exit`/`log` are injectable for unit testing; the handler factories are
 * exported so tests can invoke them directly without registering real
 * process-level listeners.
 */
type ExitFn = (code: number) => void;
type LogFn = (message: string, meta: Record<string, unknown>) => void;

const defaultExit: ExitFn = (code) => process.exit(code);
// eslint-disable-next-line no-console -- deliberate: last-gasp fatal-crash output; a structured logger's transport may already be torn down (see file header).
const defaultLog: LogFn = (message, meta) => console.error(message, meta);

export function makeUnhandledRejectionHandler(log: LogFn, exit: ExitFn) {
  return (reason: unknown): void => {
    const e = reason as { code?: unknown; message?: unknown };
    log('FATAL unhandledRejection — exiting(1) for orchestrator restart', {
      code: e?.code,
      detail: e?.message ?? String(reason),
    });
    exit(1);
  };
}

export function makeUncaughtExceptionHandler(log: LogFn, exit: ExitFn) {
  return (err: Error): void => {
    log('FATAL uncaughtException — exiting(1) for orchestrator restart', {
      detail: err.message,
    });
    exit(1);
  };
}

export function installProcessGuards(opts?: {
  exit?: ExitFn;
  log?: LogFn;
}): void {
  const exit = opts?.exit ?? defaultExit;
  const log = opts?.log ?? defaultLog;
  process.on('unhandledRejection', makeUnhandledRejectionHandler(log, exit));
  process.on('uncaughtException', makeUncaughtExceptionHandler(log, exit));
}
