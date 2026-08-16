/**
 * Extract the RETURNING rows from a TypeORM raw-write result.
 *
 * TypeORM's `query()` / `EntityManager.query()` returns the tuple
 * `[rows, affectedCount]` for an `UPDATE … RETURNING` (and INSERT/DELETE
 * RETURNING), but returns the BARE rows array for a `SELECT`. Reading an
 * `UPDATE … RETURNING` result as if it were a bare array therefore yields
 * `[rowsArray, count]` — `.map(r => r.id)` over that produces `undefined`s and
 * `.length` is always 2. That exact bug bit the boot reconciler's post-commit
 * SSE emit (finalized run ids came back `undefined`), and unit mocks that
 * returned a bare array hid it — only the real-DB e2e surfaced it.
 *
 * This normalizes BOTH shapes to the rows array, so callers can map/count
 * safely and a bare-array unit mock and the real tuple behave identically.
 */
export function returningRows<T>(raw: unknown): T[] {
  if (Array.isArray(raw) && Array.isArray(raw[0])) {
    return raw[0] as T[];
  }
  return (Array.isArray(raw) ? raw : []) as T[];
}
