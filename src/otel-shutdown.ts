/**
 * OTEL graceful-shutdown helper (pure — no @opentelemetry imports, so it is
 * cheap and safe to unit-test without booting the SDK).
 *
 * `createOtelShutdownHandler` returns a deduped, best-effort SIGTERM/SIGINT
 * handler. The `shuttingDown` latch guarantees the SDK flush runs at most once
 * even when both signals fire OR a `--watch` restart re-delivers SIGTERM (the
 * cause of the DUPLICATE "OTEL SDK shutdown failed" logs in local dev). A failed
 * flush — e.g. no collector listening on :4317 — logs a SINGLE line (gRPC code +
 * message), never the full multi-line stack, and never rethrows: Nest's own
 * shutdown hooks own process termination; this only flushes buffered spans.
 */

/** Per-export timeout (ms) for the OTLP exporters' force-flush. */
export const OTLP_TIMEOUT_MS =
  Number(process.env.OTEL_EXPORTER_OTLP_TIMEOUT) || 5000;

type WarnFn = (message: string, meta: Record<string, unknown>) => void;

// eslint-disable-next-line no-console -- deliberate: best-effort shutdown-path warn while the OTEL SDK is torn down; eval-svc has no structured logger and the transport may already be gone (see file header).
const defaultWarn: WarnFn = (message, meta) => console.warn(message, meta);

export function createOtelShutdownHandler(
  shutdownFn: () => Promise<void>,
  warn: WarnFn = defaultWarn,
): () => void {
  let shuttingDown = false;
  return () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdownFn().catch((err: unknown) => {
      const e = err as { code?: unknown; message?: unknown };
      warn('[tracing] OTEL SDK shutdown flush failed — traces may be dropped', {
        code: e?.code,
        detail: e?.message,
      });
    });
  };
}
