import { runInNewContext } from 'node:vm';
import { JSONPath } from 'jsonpath-plus';
import { EvalMatcherENUM } from '@kineticflux/shared-dto/enums/eval-matcher.enum';

// XC-dos-limits-F5 / eval-svc-05-F3: the REGEX matcher compiles + runs an
// admin-authored pattern against a model-produced string. A catastrophically-
// backtracking pattern (ReDoS) would otherwise pin the single-threaded
// eval-cell worker's event loop indefinitely. Bound it the same way the runner's
// data-mapper REGEX_REPLACE does: run inside a node:vm context that Node
// hard-kills after REGEX_TIMEOUT_MS, plus an input-length cap and a flags
// allowlist (the flags string is also admin-supplied and otherwise unvalidated).
const REGEX_TIMEOUT_MS = 100;
const REGEX_INPUT_MAX = 100_000;
const ALLOWED_REGEX_FLAGS = new Set(['g', 'i', 'm', 's', 'u', 'y']);

function isAllowedFlags(flags: string): boolean {
  // No duplicates, all in the allowlist.
  const seen = new Set<string>();
  for (const ch of flags) {
    if (!ALLOWED_REGEX_FLAGS.has(ch) || seen.has(ch)) return false;
    seen.add(ch);
  }
  return true;
}

/**
 * Run `new RegExp(pattern, flags).test(actual)` inside a timeout-bounded vm
 * context. Throws on a timeout (treated as an invalid/abusive pattern by the
 * caller) — never blocks the event loop past REGEX_TIMEOUT_MS.
 */
function boundedRegexTest(
  pattern: string,
  flags: string,
  actual: string,
): boolean {
  return runInNewContext(
    'new RegExp(pattern, flags).test(actual)',
    { pattern, flags, actual },
    { timeout: REGEX_TIMEOUT_MS },
  ) as boolean;
}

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
      const flags = input.flags ?? '';
      if (!isAllowedFlags(flags)) {
        return {
          outcome: MatcherOutcome.STRICT,
          passed: false,
          reason: `REGEX: invalid flags '${flags}'`,
        };
      }
      if (input.actual.length > REGEX_INPUT_MAX) {
        return {
          outcome: MatcherOutcome.STRICT,
          passed: false,
          reason: `REGEX: actual exceeds ${REGEX_INPUT_MAX} chars`,
        };
      }
      try {
        // ReDoS-bounded: runs in a vm context Node hard-kills after the timeout.
        const ok = boundedRegexTest(input.pattern, flags, input.actual);
        return passOrFail(ok, `REGEX /${input.pattern}/${flags}`);
      } catch (e) {
        const msg = (e as Error).message;
        if (msg.includes('Script execution timed out')) {
          return {
            outcome: MatcherOutcome.STRICT,
            passed: false,
            reason: `REGEX: pattern timed out after ${REGEX_TIMEOUT_MS}ms (likely catastrophic backtracking)`,
          };
        }
        return {
          outcome: MatcherOutcome.STRICT,
          passed: false,
          reason: `REGEX: invalid pattern: ${msg}`,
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
