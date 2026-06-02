/**
 * Composes the caller-owned abort signal with a wall-clock timeout into a single
 * AbortSignal. Every driver routes its provider call through this so timeout
 * behavior is uniform and not dependent on each SDK's bespoke `timeout` option
 * (H6 — Ollama previously had NO wall clock; Anthropic/OpenAI deferred to the
 * SDK's separate timeout arg; Gemini used a bespoke Promise.race).
 *
 * When the timeout fires, the resulting signal aborts with `reason` being a
 * `TimeoutError` DOMException (that's what `AbortSignal.timeout` produces).
 * Callers can use `isTimeoutAbort()` to distinguish a timeout-abort from a
 * caller-initiated abort and map to PROVIDER_TIMEOUT.
 */
export function effectiveSignal(opts: {
  abortSignal?: AbortSignal;
  timeoutMs?: number;
}): AbortSignal {
  const signals: AbortSignal[] = [];
  if (opts.abortSignal) signals.push(opts.abortSignal);
  if (opts.timeoutMs && opts.timeoutMs > 0) {
    signals.push(AbortSignal.timeout(opts.timeoutMs));
  }
  if (signals.length === 0) return new AbortController().signal;
  if (signals.length === 1) return signals[0];
  return AbortSignal.any(signals);
}

/**
 * True when an error reflects a wall-clock-timeout abort produced by
 * `AbortSignal.timeout` (a `TimeoutError` DOMException), so the driver can map
 * it to PROVIDER_TIMEOUT rather than a generic abort. We inspect both the error
 * itself and its `.cause`/`.reason`, because `fetch`/SDKs wrap the abort reason
 * differently (some throw the reason directly, some throw an AbortError whose
 * `.cause` is the reason).
 */
export function isTimeoutAbort(e: unknown): boolean {
  const candidates: unknown[] = [
    e,
    (e as { cause?: unknown })?.cause,
    (e as { reason?: unknown })?.reason,
  ];
  return candidates.some(
    (c) => (c as { name?: string } | undefined)?.name === 'TimeoutError',
  );
}
