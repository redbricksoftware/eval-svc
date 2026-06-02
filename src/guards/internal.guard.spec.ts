import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { InternalGuard } from './internal.guard.js';

function ctxWithHeader(authorization?: string): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers: { authorization } }),
    }),
  } as unknown as ExecutionContext;
}

function ctxWith(opts: {
  authorization?: string;
  url?: string;
}): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        headers: { authorization: opts.authorization },
        url: opts.url,
      }),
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

  describe('public health endpoints bypass auth', () => {
    for (const path of ['/healthz', '/health', '/readyz']) {
      it(`allows ${path} without an Authorization header`, () => {
        process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
        expect(guard.canActivate(ctxWith({ url: path }))).toBe(true);
      });
    }

    it('allows a health path that carries a query string', () => {
      process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
      expect(guard.canActivate(ctxWith({ url: '/readyz?probe=1' }))).toBe(true);
    });

    it('allows /readyz even when EVAL_INTERNAL_TOKEN is unset (orchestrator probes must not depend on the token)', () => {
      delete process.env.EVAL_INTERNAL_TOKEN;
      expect(guard.canActivate(ctxWith({ url: '/readyz' }))).toBe(true);
    });

    it('still guards a non-health route that lacks auth', () => {
      process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
      expect(() => guard.canActivate(ctxWith({ url: '/test-cases' }))).toThrow(
        UnauthorizedException,
      );
    });
  });
});
