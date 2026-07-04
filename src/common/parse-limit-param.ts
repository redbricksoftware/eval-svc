import { BadRequestException } from '@nestjs/common';

/**
 * Parse a `limit` query-string param into a positive integer (or undefined when
 * absent), rejecting malformed input with a 400.
 *
 * EVALSVC-BUG-015 / SEC-013 / QUAL-018: the list controllers previously did
 * `limit ? Number(limit) : undefined`, so `?limit=abc` became `NaN`. NaN is not
 * nullish, so it survived the service's `?? 20` default and the
 * `Math.min(Math.max(NaN, 1), 100)` clamp (both propagate NaN), and reached
 * TypeORM's `.take(NaN)` — a 500 (or a silently dropped LIMIT). This helper is
 * the single validation boundary shared by both list controllers.
 *
 * A non-integer (`abc`, `1.5`) is rejected; an absent or empty param yields
 * `undefined` (the service applies its own default). Range clamping stays in the
 * service (Math.min/Math.max to [1, 100]).
 */
export function parseLimitParam(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    throw new BadRequestException(
      `invalid limit '${raw}'; expected an integer`,
    );
  }
  return parsed;
}
