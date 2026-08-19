/** Bounded poll for a condition; throws a labelled error at the deadline so a
 * regression fails with a readable message instead of hanging the suite. */
export async function waitUntil(
  label: string,
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 30_000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  for (;;) {
    try {
      if (await condition()) return;
      lastErr = undefined;
    } catch (err) {
      lastErr = err;
    }
    if (Date.now() >= deadline) {
      const detail =
        lastErr instanceof Error
          ? lastErr.message
          : lastErr !== undefined
            ? JSON.stringify(lastErr)
            : undefined;
      throw new Error(
        `waitUntil timed out after ${timeoutMs}ms: ${label}${detail ? ` (last error: ${detail})` : ''}`,
      );
    }
    await new Promise<void>((r) => setTimeout(r, intervalMs));
  }
}

/** Records process-fatal events so a scenario can ASSERT the process survived,
 * instead of relying on jest happening to notice a crashed worker. */
export interface FatalRecorder {
  readonly events: string[];
  dispose(): void;
}

export function recordFatalEvents(): FatalRecorder {
  const events: string[] = [];
  const onUncaught = (err: unknown): void => {
    events.push(
      `uncaughtException: ${err instanceof Error ? err.message : String(err)}`,
    );
  };
  const onRejection = (reason: unknown): void => {
    events.push(
      `unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}`,
    );
  };
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejection);
  return {
    events,
    dispose: () => {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onRejection);
    },
  };
}
