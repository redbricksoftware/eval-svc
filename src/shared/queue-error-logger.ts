/**
 * RES-EVAL-1: every BullMQ Queue/Worker re-emits its underlying ioredis
 * connection's 'error' event as its own 'error' event (see bullmq's
 * queue-base.js / worker.js). Node's EventEmitter throws synchronously when
 * 'error' has zero listeners, so an unlistened Queue/Worker turns any Redis
 * blip (boot or mid-flight) into an unhandled exception that kills the whole
 * process. Attaching a listener — even a pure logger — converts that into
 * "log and let ioredis's own indefinite-retry reconnect", which is the
 * resilience behavior BullMQ's design assumes callers provide.
 *
 * Errors are sampled (log the first one immediately, then at most once per
 * `sampleIntervalMs`) so a sustained outage doesn't spam the log at connect-
 * retry frequency.
 */

export interface SampledLogger {
  warn(message: string, ...meta: unknown[]): void;
}

const DEFAULT_SAMPLE_INTERVAL_MS = 30_000;

/**
 * Returns a stateful handler suitable for `.on('error', handler)`. First
 * error logs immediately; subsequent errors within `sampleIntervalMs` of the
 * last logged line are counted but suppressed; the next logged line reports
 * how many were suppressed since.
 */
export function createSampledErrorLogger(
  label: string,
  logger: SampledLogger,
  sampleIntervalMs: number = DEFAULT_SAMPLE_INTERVAL_MS,
): (err: Error) => void {
  let totalCount = 0;
  let suppressedSinceLastLog = 0;
  let lastLoggedAt = 0;

  return (err: Error): void => {
    totalCount += 1;
    const now = Date.now();
    const dueToLog =
      lastLoggedAt === 0 || now - lastLoggedAt >= sampleIntervalMs;
    if (!dueToLog) {
      suppressedSinceLastLog += 1;
      return;
    }
    const suppressedNote =
      suppressedSinceLastLog > 0
        ? ` (${suppressedSinceLastLog} suppressed since last log)`
        : '';
    logger.warn(
      `[${label}] Redis connection error (#${totalCount})${suppressedNote}: ${err.message}`,
    );
    lastLoggedAt = now;
    suppressedSinceLastLog = 0;
  };
}

/** Minimal shape both BullMQ Queue and Worker instances satisfy (EventEmitter). */
export interface ErrorEmitter {
  on(event: 'error', listener: (err: Error) => void): unknown;
}

/**
 * Attaches a sampled error logger to a Queue or Worker instance's 'error'
 * event. Turns "crash the process" into "log and let ioredis reconnect".
 */
export function attachQueueErrorLogger(
  emitter: ErrorEmitter,
  label: string,
  logger: SampledLogger,
  sampleIntervalMs?: number,
): void {
  emitter.on(
    'error',
    createSampledErrorLogger(label, logger, sampleIntervalMs),
  );
}
