import { assertEvalInternalToken } from './assert-internal-token.js';

describe('assertEvalInternalToken (XC-jwt-cors-cookies-F6)', () => {
  it('throws in production when the token is missing', () => {
    expect(() => assertEvalInternalToken('production', undefined)).toThrow(
      /EVAL_INTERNAL_TOKEN must be set/,
    );
  });

  it('throws in staging when the token is empty/whitespace', () => {
    expect(() => assertEvalInternalToken('staging', '   ')).toThrow(
      /EVAL_INTERNAL_TOKEN must be set/,
    );
  });

  it('passes in production when the token is present', () => {
    expect(() =>
      assertEvalInternalToken('production', 'tok-123'),
    ).not.toThrow();
  });

  it.each(['development', 'test'])(
    'is a no-op in non-deployed env %s even with no token',
    (env) => {
      expect(() => assertEvalInternalToken(env, undefined)).not.toThrow();
    },
  );

  it.each([undefined, '', 'Production', 'staging '])(
    'fails closed in unset/unrecognized env %s when the token is missing',
    (env) => {
      expect(() => assertEvalInternalToken(env, undefined)).toThrow(
        /EVAL_INTERNAL_TOKEN must be set/,
      );
    },
  );
});
