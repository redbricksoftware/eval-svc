import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { InternalGuard } from './internal.guard.js';

function ctxWithHeader(authorization?: string): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers: { authorization } }),
    }),
  } as unknown as ExecutionContext;
}

describe('InternalGuard', () => {
  const original = process.env.EVAL_INTERNAL_TOKEN;
  let guard: InternalGuard;

  beforeEach(() => {
    guard = new InternalGuard();
  });

  afterEach(() => {
    if (original === undefined) delete process.env.EVAL_INTERNAL_TOKEN;
    else process.env.EVAL_INTERNAL_TOKEN = original;
  });

  it('fails closed when EVAL_INTERNAL_TOKEN is unset (not open, even in dev)', () => {
    delete process.env.EVAL_INTERNAL_TOKEN;
    delete process.env.NODE_ENV;
    expect(() => guard.canActivate(ctxWithHeader('Bearer anything'))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects a missing Authorization header', () => {
    process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
    expect(() => guard.canActivate(ctxWithHeader(undefined))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects a wrong token', () => {
    process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
    expect(() => guard.canActivate(ctxWithHeader('Bearer wrong'))).toThrow(
      UnauthorizedException,
    );
  });

  it('accepts the correct token', () => {
    process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
    expect(guard.canActivate(ctxWithHeader('Bearer tok-123'))).toBe(true);
  });
});
