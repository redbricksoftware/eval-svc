import {
  type ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { EvalMcpAuthService } from './eval-mcp-auth.service.js';
import { EvalMcpScopeGuard } from './eval-mcp-scope.guard.js';
import {
  MCP_REQUIRED_SCOPES_KEY,
  type McpPrincipal,
} from './mcp-auth.types.js';

function makePrincipal(scopes: string[], role = 'viewer'): McpPrincipal {
  return {
    actorId: 'actor-1',
    authMode: 'api_key',
    role,
    scopes: new Set(scopes),
  };
}

function makeMcpExecContext(opts: {
  toolName?: string;
  authInfo?: { extra?: Record<string, unknown> };
  request?: Record<string, unknown>;
  innerContext?: Record<string, unknown>;
}): ExecutionContext {
  const mcpCtx = {
    name: opts.toolName,
    authInfo: opts.authInfo,
    request: opts.request,
    ...(opts.innerContext ?? {}),
  };
  return {
    getType: () => 'mcp',
    getHandler: () => function handler() {},
    getClass: () => class Dummy {},
    getArgs: () => [{}, mcpCtx],
    getArgByIndex: (idx: number) => (idx === 0 ? {} : mcpCtx),
  } as unknown as ExecutionContext;
}

describe('EvalMcpScopeGuard', () => {
  function makeGuard(
    authenticateRequest: jest.Mock = jest.fn().mockResolvedValue(null),
    decoratorScopes?: readonly string[],
  ) {
    const authService = {
      authenticateRequest,
    } as unknown as EvalMcpAuthService;
    const reflector = {
      getAllAndOverride: jest.fn((key: unknown) =>
        key === MCP_REQUIRED_SCOPES_KEY ? decoratorScopes : undefined,
      ),
    } as unknown as Reflector;
    return {
      guard: new EvalMcpScopeGuard(authService, reflector),
      authenticateRequest,
      reflector,
    };
  }

  it('rejects unsupported execution context types', async () => {
    const { guard } = makeGuard();
    const ctx = { getType: () => 'ws' } as unknown as ExecutionContext;
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('authenticates HTTP contexts and attaches mcpPrincipal to request', async () => {
    const principal = makePrincipal(['eval:read']);
    const authFn = jest.fn().mockResolvedValue(principal);
    const { guard } = makeGuard(authFn);
    const req: Record<string, unknown> = { headers: {} };
    const ctx = {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.mcpPrincipal).toBe(principal);
  });

  it('throws UnauthorizedException for MCP context with no resolvable principal', async () => {
    const { guard } = makeGuard();
    const ctx = makeMcpExecContext({
      toolName: 'eval_svc_list_test_cases',
      innerContext: {},
    });
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('resolves principal from authInfo.extra.principal and allows authorized tool', async () => {
    const principal = makePrincipal(['eval:read']);
    const { guard } = makeGuard();
    const req: Record<string, unknown> = {};
    const ctx = makeMcpExecContext({
      toolName: 'eval_svc_list_test_cases',
      authInfo: { extra: { principal } },
      request: req,
    });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.mcpPrincipal).toBe(principal);
  });

  it('resolves principal from req.mcpPrincipal', async () => {
    const principal = makePrincipal(['eval:read']);
    const { guard } = makeGuard();
    const ctx = makeMcpExecContext({
      toolName: 'eval_svc_list_test_cases',
      request: { mcpPrincipal: principal },
    });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('resolves principal via authService.authenticateRequest(req) when not cached', async () => {
    const principal = makePrincipal(['eval:read']);
    const authFn = jest.fn().mockResolvedValue(principal);
    const { guard } = makeGuard(authFn);
    const req: Record<string, unknown> = {
      headers: { authorization: 'Bearer x' },
    };
    const ctx = makeMcpExecContext({
      toolName: 'eval_svc_list_test_cases',
      request: req,
    });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(authFn).toHaveBeenCalledWith(req);
  });

  it('falls back to innerContext.requestInfo headers when request is absent', async () => {
    const principal = makePrincipal(['eval:read']);
    const authFn = jest.fn().mockResolvedValue(principal);
    const { guard } = makeGuard(authFn);
    const ctx = makeMcpExecContext({
      toolName: 'eval_svc_list_test_cases',
      innerContext: {
        requestInfo: {
          headers: new Headers({ Authorization: 'Bearer abc' }),
          url: '/v1/mcp',
          method: 'POST',
        },
      },
    });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(authFn).toHaveBeenCalledWith({
      headers: { authorization: 'Bearer abc' },
      url: '/v1/mcp',
      method: 'POST',
    });
  });

  it('throws ForbiddenException when tool name is missing or unregistered', async () => {
    const principal = makePrincipal(['eval:read', 'eval:write', 'eval:admin']);
    const { guard } = makeGuard();

    await expect(
      guard.canActivate(
        makeMcpExecContext({
          toolName: undefined,
          authInfo: { extra: { principal } },
        }),
      ),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      guard.canActivate(
        makeMcpExecContext({
          toolName: 'eval_svc_does_not_exist',
          authInfo: { extra: { principal } },
        }),
      ),
    ).rejects.toThrow(/not registered/);
  });

  it('throws ForbiddenException when principal lacks decorator or registry scopes', async () => {
    const principal = makePrincipal(['eval:read']);
    const { guard } = makeGuard(undefined, ['eval:admin']);

    await expect(
      guard.canActivate(
        makeMcpExecContext({
          toolName: 'eval_svc_list_test_cases',
          authInfo: { extra: { principal } },
        }),
      ),
    ).rejects.toThrow(/Insufficient scope/);
  });
});
