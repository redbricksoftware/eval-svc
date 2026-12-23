/**
 * RW-POLISH-eval-1: maximum wall-clock lifetime for a single run's SSE stream,
 * in milliseconds. Once reached, SseEventBus force-completes the stream (a
 * clean end, identical in shape to a normal client disconnect) even if no
 * terminal run event has arrived.
 *
 * Without this cap, a run whose reconciliation is missed (see the eval-svc
 * resilience audit, §5) leaves its SSE stream open forever — heartbeating
 * every 30s with no terminal frame, and holding svc's proxy socket open for
 * just as long. A client that has not seen run.completed has to connect again
 * after a clean end, as eval-svc-ui does (eval-svc-008-01); the new connection
 * immediately re-learns the run's current state from the DB (buildSnapshot in
 * runs.controller.ts), so forcing closure here loses nothing but an idle socket.
 *
 * Default 30 minutes. Env-tunable via SSE_MAX_STREAM_MS, mirroring the
 * EVAL_CELL_TIMEOUT_MS pattern (llmMcpClient/cell-timeout.ts).
 */
export const SSE_MAX_STREAM_MS: number = (() => {
  const raw = process.env.SSE_MAX_STREAM_MS;
  if (!raw) return 30 * 60_000;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 30 * 60_000;
})();
