interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

function parseIntStrict(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function parseField(
  field: string,
  min: number,
  max: number,
  normalizeValue?: (v: number) => number,
):
  | { ok: true; values: Set<number>; wildcard: boolean }
  | { ok: false; reason: string } {
  const values = new Set<number>();
  const trimmed = field.trim();
  if (!trimmed) return { ok: false, reason: 'empty field' };

  const wildcard = trimmed === '*';
  const segments = trimmed.split(',');
  for (const segment of segments) {
    if (!segment) return { ok: false, reason: `empty item in "${field}"` };
    const slashParts = segment.split('/');
    if (slashParts.length > 2) {
      return { ok: false, reason: `invalid step syntax "${segment}"` };
    }
    const [rangePart, stepPart] = slashParts;
    let step = 1;
    if (stepPart !== undefined) {
      const parsedStep = parseIntStrict(stepPart);
      if (parsedStep === null || parsedStep <= 0) {
        return { ok: false, reason: `invalid step "${stepPart}"` };
      }
      step = parsedStep;
    }

    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2) {
        return { ok: false, reason: `invalid range "${rangePart}"` };
      }
      const s = parseIntStrict(bounds[0]);
      const e = parseIntStrict(bounds[1]);
      if (s === null || e === null) {
        return { ok: false, reason: `non-integer range "${rangePart}"` };
      }
      if (s < min || s > max || e < min || e > max) {
        return {
          ok: false,
          reason: `value out of range (${min}-${max}) in "${rangePart}"`,
        };
      }
      if (s > e) {
        return {
          ok: false,
          reason: `range start exceeds end in "${rangePart}"`,
        };
      }
      start = s;
      end = e;
    } else {
      const single = parseIntStrict(rangePart);
      if (single === null) {
        return { ok: false, reason: `invalid number "${rangePart}"` };
      }
      if (single < min || single > max) {
        return {
          ok: false,
          reason: `value ${single} out of range (${min}-${max})`,
        };
      }
      start = single;
      end = stepPart !== undefined ? max : single;
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeValue ? normalizeValue(v) : v);
    }
  }

  if (values.size === 0) {
    return { ok: false, reason: `field "${field}" matched no values` };
  }
  return { ok: true, values, wildcard };
}

function parseCron(
  expr: string,
): { ok: true; cron: ParsedCron } | { ok: false; reason: string } {
  const trimmed = expr.trim();
  if (!trimmed) {
    return { ok: false, reason: 'Cron expression must not be empty' };
  }
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    return {
      ok: false,
      reason:
        'Cron expression must have exactly 5 fields (minute hour day-of-month month day-of-week)',
    };
  }

  const minutes = parseField(fields[0], 0, 59);
  if (!minutes.ok)
    return { ok: false, reason: `Invalid minute: ${minutes.reason}` };

  const hours = parseField(fields[1], 0, 23);
  if (!hours.ok) return { ok: false, reason: `Invalid hour: ${hours.reason}` };

  const daysOfMonth = parseField(fields[2], 1, 31);
  if (!daysOfMonth.ok)
    return { ok: false, reason: `Invalid day-of-month: ${daysOfMonth.reason}` };

  const months = parseField(fields[3], 1, 12);
  if (!months.ok)
    return { ok: false, reason: `Invalid month: ${months.reason}` };

  // Accept 7 as Sunday (0), matching standard Vixie cron.
  const daysOfWeek = parseField(fields[4], 0, 7, (v) => (v === 7 ? 0 : v));
  if (!daysOfWeek.ok)
    return { ok: false, reason: `Invalid day-of-week: ${daysOfWeek.reason}` };

  return {
    ok: true,
    cron: {
      minutes: minutes.values,
      hours: hours.values,
      daysOfMonth: daysOfMonth.values,
      months: months.values,
      daysOfWeek: daysOfWeek.values,
      domWildcard: daysOfMonth.wildcard,
      dowWildcard: daysOfWeek.wildcard,
    },
  };
}

export function validateCronExpression(
  expr: string,
): { valid: true } | { valid: false; reason: string } {
  const parsed = parseCron(expr);
  if (!parsed.ok) return { valid: false, reason: parsed.reason };
  return { valid: true };
}

function dayMatches(cron: ParsedCron, dom: number, dow: number): boolean {
  const domOk = cron.daysOfMonth.has(dom);
  const dowOk = cron.daysOfWeek.has(dow);
  if (cron.domWildcard && cron.dowWildcard) return true;
  if (cron.domWildcard) return dowOk;
  if (cron.dowWildcard) return domOk;
  // Standard cron semantics: when both dom and dow are restricted, match either.
  return domOk || dowOk;
}

/**
 * Computes the next whole-minute UTC timestamp strictly after `after` matching
 * the 5-field cron expression. Throws if the expression is invalid or cannot
 * match within 5 years (e.g. Feb 31).
 */
export function computeNextCronRun(
  expr: string,
  after: Date = new Date(),
): Date {
  const parsed = parseCron(expr);
  if (!parsed.ok) {
    throw new Error(`Invalid cron expression "${expr}": ${parsed.reason}`);
  }
  const { cron } = parsed;

  const candidate = new Date(after.getTime());
  candidate.setUTCSeconds(0, 0);
  candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);

  const maxYear = after.getUTCFullYear() + 5;
  const maxIterations = 2000;

  for (let i = 0; i < maxIterations; i++) {
    const year = candidate.getUTCFullYear();
    if (year > maxYear) break;

    const month = candidate.getUTCMonth() + 1;
    if (!cron.months.has(month)) {
      candidate.setUTCMonth(candidate.getUTCMonth() + 1, 1);
      candidate.setUTCHours(0, 0, 0, 0);
      continue;
    }

    const dom = candidate.getUTCDate();
    const dow = candidate.getUTCDay();
    if (!dayMatches(cron, dom, dow)) {
      candidate.setUTCDate(dom + 1);
      candidate.setUTCHours(0, 0, 0, 0);
      continue;
    }

    const hour = candidate.getUTCHours();
    if (!cron.hours.has(hour)) {
      candidate.setUTCHours(hour + 1, 0, 0, 0);
      continue;
    }

    const minute = candidate.getUTCMinutes();
    if (!cron.minutes.has(minute)) {
      candidate.setUTCMinutes(minute + 1, 0, 0);
      continue;
    }

    return candidate;
  }

  throw new Error(
    `Cron expression "${expr}" has no matching run time within 5 years`,
  );
}
