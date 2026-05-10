import { EvalPresenceENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-presence.enum';

export enum PresenceOutcome {
  /** The field passed presence; the matcher should be skipped. */
  PASS_NO_CHECK = 'PASS_NO_CHECK',
  /** Presence is OK; run the matcher. */
  CONTINUE = 'CONTINUE',
  /** Presence failed; the field rule fails without running the matcher. */
  FAIL = 'FAIL',
}

export function evaluatePresence(
  presence: EvalPresenceENUM,
  actual: unknown,
  isPresent: boolean,
): PresenceOutcome {
  switch (presence) {
    case EvalPresenceENUM.REQUIRED:
      return !isPresent || actual === null
        ? PresenceOutcome.FAIL
        : PresenceOutcome.CONTINUE;
    case EvalPresenceENUM.OPTIONAL:
      return !isPresent
        ? PresenceOutcome.PASS_NO_CHECK
        : PresenceOutcome.CONTINUE;
    case EvalPresenceENUM.FORBIDDEN:
      return isPresent ? PresenceOutcome.FAIL : PresenceOutcome.PASS_NO_CHECK;
    case EvalPresenceENUM.ALLOW_NULL:
      if (!isPresent) return PresenceOutcome.FAIL;
      if (actual === null) return PresenceOutcome.PASS_NO_CHECK;
      return PresenceOutcome.CONTINUE;
    default:
      return PresenceOutcome.FAIL;
  }
}
