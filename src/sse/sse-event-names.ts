/**
 * Canonical SSE event-name constants for the run event stream.
 *
 * The wire contract (memory: "SSE wire format: type must live in data payload"):
 * every frame carries its `type` BOTH on the SSE `event:` line AND inside the
 * JSON `data` payload — the eval-svc-ui client reads `JSON.parse(ev.data).type`.
 *
 * Importing these constants (rather than inlining the string literals at each
 * producer/consumer) keeps the producer side (`eval-run-finalize.worker`,
 * `eval-cell.worker`, the controller snapshot) and the consumer side (the SSE
 * bus's terminal-detection branch, and any test asserting delivery) in lockstep.
 * A rename here is a single edit, and a test that imports the constant can never
 * silently drift from a typo'd literal.
 */
export const SSE_EVENT = {
  /** A cell transitioned to RUNNING. Carries the cell's new status. */
  CELL_STATUS: 'cell.status',
  /** A single cell finished (passed/failed/errored). Carries per-cell counters. */
  CELL_COMPLETED: 'cell.completed',
  /** The run reached a terminal status. Auto-completes + tears down the stream. */
  RUN_COMPLETED: 'run.completed',
  /** Initial frame for a still-running run on (re)subscribe — primes counters. */
  RUN_SNAPSHOT: 'run.snapshot',
  /** Keep-alive frame emitted on an interval so idle connections stay open. */
  HEARTBEAT: 'heartbeat',
} as const;

export type SseEventName = (typeof SSE_EVENT)[keyof typeof SSE_EVENT];
