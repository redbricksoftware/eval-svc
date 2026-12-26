import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { InternalGuard } from './internal.guard.js';

function ctxWithHeader(authorization?: string): ExecutionContext {
  return {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => ({ headers: { authorization } }),
    }),
  } as unknown as ExecutionContext;
}

function ctxWith(opts: {
  authorization?: string;
  url?: string;
  method?: string;
}): ExecutionContext {
  return {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => ({
        headers: { authorization: opts.authorization },
        url: opts.url,
        method: opts.method,
      }),
    }),
  } as unknown as ExecutionContext;
}

describe('InternalGuard', () => {
  const original = process.env.EVAL_INTERNAL_TOKEN;
  const originalPrefix = process.env.EVAL_GLOBAL_PREFIX;
  let guard: InternalGuard;

  beforeEach(() => {
    guard = new InternalGuard();
  });

  afterEach(() => {
    if (original === undefined) delete process.env.EVAL_INTERNAL_TOKEN;
    else process.env.EVAL_INTERNAL_TOKEN = original;
    if (originalPrefix === undefined) delete process.env.EVAL_GLOBAL_PREFIX;
    else process.env.EVAL_GLOBAL_PREFIX = originalPrefix;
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

  it('rejects a correct-prefix token of a different length (EVALSVC-SEC-009 — length-independent compare)', () => {
    process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
    // Same leading bytes, shorter and longer — the digest compare must reject
    // both without the old length short-circuit that leaked the token length.
    expect(() => guard.canActivate(ctxWithHeader('Bearer tok-12'))).toThrow(
      UnauthorizedException,
    );
    expect(() => guard.canActivate(ctxWithHeader('Bearer tok-1234'))).toThrow(
      UnauthorizedException,
    );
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

    // eval-svc-01-F1: the bypass tolerates exactly one CONFIGURED global prefix
    // (EVAL_GLOBAL_PREFIX), not arbitrary nesting via a free-form endsWith.
    it('allows /api/health when EVAL_GLOBAL_PREFIX=api (eval-svc-15 intent preserved)', () => {
      process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
      process.env.EVAL_GLOBAL_PREFIX = 'api';
      expect(guard.canActivate(ctxWith({ url: '/api/health' }))).toBe(true);
    });

    it('allows /api/healthz and /api/readyz under the configured prefix', () => {
      process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
      process.env.EVAL_GLOBAL_PREFIX = '/api/';
      expect(guard.canActivate(ctxWith({ url: '/api/healthz' }))).toBe(true);
      expect(guard.canActivate(ctxWith({ url: '/api/readyz' }))).toBe(true);
    });

    // eval-svc-01-F1: a DATA route ending in a health segment must NOT bypass
    // auth — the old endsWith matched these and eroded the guard's safety margin.
    it('GUARDS a data sub-resource ending in /health (eval-svc-01-F1)', () => {
      process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
      delete process.env.EVAL_GLOBAL_PREFIX;
      expect(() =>
        guard.canActivate(ctxWith({ url: '/test-cases/health' })),
      ).toThrow(UnauthorizedException);
    });

    it('GUARDS a prefixed health path when no prefix is configured (eval-svc-01-F1)', () => {
      process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
      delete process.env.EVAL_GLOBAL_PREFIX;
      expect(() => guard.canActivate(ctxWith({ url: '/api/health' }))).toThrow(
        UnauthorizedException,
      );
    });

    it('still guards a non-health path like /not-health', () => {
      process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
      expect(() => guard.canActivate(ctxWith({ url: '/not-health' }))).toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('webhook trigger bypass', () => {
    const validUuid = '01900000-0000-7000-8000-000000000001';

    it('allows POST /webhooks/test-cases/:uuid/trigger without internal token', () => {
      process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
      expect(
        guard.canActivate(
          ctxWith({
            method: 'POST',
            url: `/webhooks/test-cases/${validUuid}/trigger`,
          }),
        ),
      ).toBe(true);
    });

    it('still guards GET or non-matching webhook paths', () => {
      process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
      expect(() =>
        guard.canActivate(
          ctxWith({
            method: 'GET',
            url: `/webhooks/test-cases/${validUuid}/trigger`,
          }),
        ),
      ).toThrow(UnauthorizedException);
      expect(() =>
        guard.canActivate(
          ctxWith({
            method: 'POST',
            url: '/webhooks/test-cases/not-a-uuid/trigger',
          }),
        ),
      ).toThrow(UnauthorizedException);
      expect(() =>
        guard.canActivate(
          ctxWith({
            method: 'POST',
            url: `/webhooks/other/${validUuid}`,
          }),
        ),
      ).toThrow(UnauthorizedException);
    });
  });

  describe('MCP path delegation', () => {
    const origMcpEnabled = process.env.EVAL_MCP_ENABLED;

    afterEach(() => {
      if (origMcpEnabled === undefined) delete process.env.EVAL_MCP_ENABLED;
      else process.env.EVAL_MCP_ENABLED = origMcpEnabled;
    });

    it('rejects /v1/mcp and mcp contexts when EVAL_MCP_ENABLED is not true', () => {
      process.env.EVAL_INTERNAL_TOKEN = 'tok-123';
      delete process.env.EVAL_MCP_ENABLED;
      expect(() => guard.canActivate(ctxWith({ url: '/v1/mcp' }))).toThrow(
        UnauthorizedException,
      );
      expect(() =>
        guard.canActivate({
          getType: () => 'mcp',
        } as unknown as ExecutionContext),
      ).toThrow(UnauthorizedException);
    });

    it('delegates /v1/mcp, prefixed /v1/mcp, RFC 9728 well-known paths, and mcp context when EVAL_MCP_ENABLED=true', () => {
      delete process.env.EVAL_INTERNAL_TOKEN;
      process.env.EVAL_MCP_ENABLED = 'true';
      process.env.EVAL_GLOBAL_PREFIX = 'eval';

      expect(guard.canActivate(ctxWith({ url: '/v1/mcp' }))).toBe(true);
      expect(guard.canActivate(ctxWith({ url: '/v1/mcp/' }))).toBe(true);
      expect(guard.canActivate(ctxWith({ url: '/eval/v1/mcp' }))).toBe(true);
      expect(
        guard.canActivate(
          ctxWith({ url: '/.well-known/oauth-protected-resource' }),
        ),
      ).toBe(true);
      expect(
        guard.canActivate(
          ctxWith({ url: '/.well-known/oauth-protected-resource/v1/mcp' }),
        ),
      ).toBe(true);
      expect(
        guard.canActivate({
          getType: () => 'mcp',
        } as unknown as ExecutionContext),
      ).toBe(true);
      expect(() => guard.canActivate(ctxWith({ url: '/test-cases' }))).toThrow(
        UnauthorizedException,
      );
      expect(() =>
        guard.canActivate(
          ctxWith({
            url: '/.well-known/oauth-protected-resource/../test-cases',
          }),
        ),
      ).toThrow(UnauthorizedException);
      expect(() =>
        guard.canActivate(
          ctxWith({
            url: '/.well-known/oauth-protected-resource/%2e%2e/test-cases',
          }),
        ),
      ).toThrow(UnauthorizedException);
    });
  });
});
