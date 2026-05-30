import { JSONPath } from 'jsonpath-plus';
import { EvalMatcherENUM } from '@kineticflux/shared-dto/enums/eval-matcher.enum';

export enum MatcherOutcome {
  STRICT = 'STRICT',
  LLM_JUDGE_DEFER = 'LLM_JUDGE_DEFER',
}

export interface MatcherInput {
  matcher: EvalMatcherENUM;
  actual: unknown;
  expected?: unknown;
  values?: unknown[];
  pattern?: string;
  flags?: string;
  jsonPathExpression?: string;
  /** Full captured args; used by JSONPATH_EQUALS to query against the root. */
  rootActual: Record<string, unknown>;
}

export interface MatcherResult {
  outcome: MatcherOutcome;
  passed: boolean;
  reason?: string;
}

export function applyMatcher(input: MatcherInput): MatcherResult {
  switch (input.matcher) {
    case EvalMatcherENUM.EQUALS: {
      const ok = deepEqual(input.actual, input.expected);
      return {
        outcome: MatcherOutcome.STRICT,
        passed: ok,
        reason: ok
          ? undefined
          : `EQUALS: ${stringify(input.actual)} !== ${stringify(input.expected)}`,
      };
    }
    case EvalMatcherENUM.CONTAINS: {
      if (
        typeof input.actual === 'string' &&
        typeof input.expected === 'string'
      ) {
        return passOrFail(
          input.actual.includes(input.expected),
          `CONTAINS substring`,
        );
      }
      if (Array.isArray(input.actual)) {
        return passOrFail(
          input.actual.some((v) => deepEqual(v, input.expected)),
          `CONTAINS array element`,
        );
      }
      return {
        outcome: MatcherOutcome.STRICT,
        passed: false,
        reason: `CONTAINS: actual is ${typeof input.actual}, not string|array`,
      };
    }
    case EvalMatcherENUM.REGEX: {
      if (typeof input.actual !== 'string') {
        return {
          outcome: MatcherOutcome.STRICT,
          passed: false,
          reason: `REGEX: actual is ${typeof input.actual}, not string`,
        };
      }
      if (!input.pattern) {
        return {
          outcome: MatcherOutcome.STRICT,
          passed: false,
          reason: 'REGEX: missing pattern',
        };
      }
      try {
        const re = new RegExp(input.pattern, input.flags ?? '');
        const ok = re.test(input.actual);
        return passOrFail(ok, `REGEX /${input.pattern}/${input.flags ?? ''}`);
      } catch (e) {
        return {
          outcome: MatcherOutcome.STRICT,
          passed: false,
          reason: `REGEX: invalid pattern: ${(e as Error).message}`,
        };
      }
    }
    case EvalMatcherENUM.ONE_OF: {
      if (!Array.isArray(input.values)) {
        return {
          outcome: MatcherOutcome.STRICT,
          passed: false,
          reason: 'ONE_OF: missing values',
        };
      }
      const ok = input.values.some((v) => deepEqual(v, input.actual));
      return passOrFail(
        ok,
        `ONE_OF [${input.values.map(stringify).join(', ')}]`,
      );
    }
    case EvalMatcherENUM.JSONPATH_EQUALS: {
      if (!input.jsonPathExpression) {
        return {
          outcome: MatcherOutcome.STRICT,
          passed: false,
          reason: 'JSONPATH_EQUALS: missing jsonPathExpression',
        };
      }
      // JSONPath defaults its result generic to `any`; with wrap:true it
      // returns a match array, so pin the generic to `unknown[]`.
      const r = JSONPath<unknown[]>({
        path: input.jsonPathExpression,
        json: input.rootActual,
        wrap: true,
      });
      const ok = deepEqual(r, input.expected);
      return passOrFail(
        ok,
        `JSONPATH_EQUALS ${input.jsonPathExpression} → ${stringify(r)}`,
      );
    }
    case EvalMatcherENUM.LLM_JUDGE:
      return { outcome: MatcherOutcome.LLM_JUDGE_DEFER, passed: false };
    default:
      return {
        outcome: MatcherOutcome.STRICT,
        passed: false,
        reason: `unknown matcher: ${input.matcher as string}`,
      };
  }
}

function passOrFail(ok: boolean, label: string): MatcherResult {
  return {
    outcome: MatcherOutcome.STRICT,
    passed: ok,
    reason: ok ? undefined : `${label} failed`,
  };
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return a === b;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ak = Object.keys(a).sort();
    const bk = Object.keys(b).sort();
    if (ak.length !== bk.length || ak.some((k, i) => k !== bk[i])) return false;
    return ak.every((k) =>
      deepEqual(
        (a as Record<string, unknown>)[k],
        (b as Record<string, unknown>)[k],
      ),
    );
  }
  return false;
}

function stringify(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
