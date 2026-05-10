import { EvalPresenceENUM } from '@kineticflux/shared-dto/dist/shared/enums/eval-presence.enum';
import { evaluatePresence, PresenceOutcome } from './presence';

describe('evaluatePresence', () => {
  it('REQUIRED + present (non-null) → CONTINUE', () => {
    expect(evaluatePresence(EvalPresenceENUM.REQUIRED, 'value', true)).toBe(
      PresenceOutcome.CONTINUE,
    );
  });
  it('REQUIRED + absent → FAIL', () => {
    expect(evaluatePresence(EvalPresenceENUM.REQUIRED, undefined, false)).toBe(
      PresenceOutcome.FAIL,
    );
  });
  it('REQUIRED + null → FAIL', () => {
    expect(evaluatePresence(EvalPresenceENUM.REQUIRED, null, true)).toBe(
      PresenceOutcome.FAIL,
    );
  });
  it('OPTIONAL + absent → PASS_NO_CHECK', () => {
    expect(evaluatePresence(EvalPresenceENUM.OPTIONAL, undefined, false)).toBe(
      PresenceOutcome.PASS_NO_CHECK,
    );
  });
  it('OPTIONAL + present → CONTINUE', () => {
    expect(evaluatePresence(EvalPresenceENUM.OPTIONAL, 'v', true)).toBe(
      PresenceOutcome.CONTINUE,
    );
  });
  it('FORBIDDEN + present → FAIL', () => {
    expect(evaluatePresence(EvalPresenceENUM.FORBIDDEN, 'v', true)).toBe(
      PresenceOutcome.FAIL,
    );
  });
  it('FORBIDDEN + absent → PASS_NO_CHECK', () => {
    expect(evaluatePresence(EvalPresenceENUM.FORBIDDEN, undefined, false)).toBe(
      PresenceOutcome.PASS_NO_CHECK,
    );
  });
  it('ALLOW_NULL + present (non-null) → CONTINUE', () => {
    expect(evaluatePresence(EvalPresenceENUM.ALLOW_NULL, 'v', true)).toBe(
      PresenceOutcome.CONTINUE,
    );
  });
  it('ALLOW_NULL + null → PASS_NO_CHECK', () => {
    expect(evaluatePresence(EvalPresenceENUM.ALLOW_NULL, null, true)).toBe(
      PresenceOutcome.PASS_NO_CHECK,
    );
  });
  it('ALLOW_NULL + absent → FAIL (must be present even if null)', () => {
    expect(
      evaluatePresence(EvalPresenceENUM.ALLOW_NULL, undefined, false),
    ).toBe(PresenceOutcome.FAIL);
  });
});
