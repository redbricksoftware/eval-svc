/** How long a request waits for the queue. */
export const QUEUE_WAIT_MS = 3_000;

/**
 * The outcome of `work`, or an error after QUEUE_WAIT_MS. While Redis is away BullMQ
 * waits for it, for as long as it takes, and a caller without an answer would ask again
 * and pay twice (eval-svc-007-02).
 *
 * The work itself goes on. A job that is added late has the id that the sweep gives it
 * too, so there is one, and the worker skips it if the cell has moved on.
 */
export async function withinQueueWait<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer in ${QUEUE_WAIT_MS} ms`)),
      QUEUE_WAIT_MS,
    );
  });
  // Prevent unhandledRejection if `limit` rejects before `work` settles.
  void work.catch(() => undefined);
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}
