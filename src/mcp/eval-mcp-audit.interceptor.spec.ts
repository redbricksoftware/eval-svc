import {
  HttpException,
  HttpStatus,
  type ExecutionContext,
} from '@nestjs/common';
import { jest } from '@jest/globals';
import { lastValueFrom, of, throwError } from 'rxjs';
import { EvalMcpAuditInterceptor } from './eval-mcp-audit.interceptor.js';
import { REDACTED } from './mcp-output-sanitizer.js';

function makeMcpContext(opts: {
  tool?: string;
  dryRun?: boolean;
  actorId?: string;
}): ExecutionContext {
  const req = {
    mcpPrincipal: {
      actorId: opts.actorId ?? 'apiKey:k1',
      authMode: 'api_key',
      role: 'admin',
      scopes: new Set(['eval:read', 'eval:write', 'eval:admin']),
      apiKeyId: 'k1',
    },
  };
  return {
    getType: () => 'mcp',
    getHandler: () => ({ name: opts.tool ?? 'eval_svc_list_test_cases' }),
    getClass: () => class Dummy {},
    getArgByIndex: (i: number) =>
      i === 0
        ? {
            dryRun: opts.dryRun ?? false,
            secretArg: 'sk-should-never-be-logged',
          }
        : {
            request: req,
            authInfo: { extra: { principal: req.mcpPrincipal } },
            name: opts.tool ?? 'eval_svc_list_test_cases',
          },
    getArgs: () => [
      { dryRun: opts.dryRun ?? false, secretArg: 'sk-should-never-be-logged' },
      {
        request: req,
        authInfo: { extra: { principal: req.mcpPrincipal } },
        name: opts.tool ?? 'eval_svc_list_test_cases',
      },
    ],
  } as unknown as ExecutionContext;
}

describe('EvalMcpAuditInterceptor', () => {
  it('passes through non-mcp contexts unchanged', async () => {
    const interceptor = new EvalMcpAuditInterceptor();
    const httpCtx = { getType: () => 'http' } as unknown as ExecutionContext;
    const res = await lastValueFrom(
      interceptor.intercept(httpCtx, { handle: () => of({ apiKey: 'raw' }) }),
    );
    expect(res).toEqual({ apiKey: 'raw' });
  });

  it('sanitizes successful MCP outputs before returning', async () => {
    const interceptor = new EvalMcpAuditInterceptor();
    const ctx = makeMcpContext({ tool: 'eval_svc_get_settings', dryRun: true });
    const res = await lastValueFrom(
      interceptor.intercept(ctx, {
        handle: () =>
          of({ anthropicApiKey: 'sk-ant-1234567890abcdef', tokensIn: 42 }),
      }),
    );
    expect(res).toEqual({ anthropicApiKey: REDACTED, tokensIn: 42 });
  });

  it('redacts thrown HttpException, plain Error, and string errors before rethrowing', async () => {
    const interceptor = new EvalMcpAuditInterceptor();
    const ctx = makeMcpContext({ tool: 'eval_svc_test_provider' });

    await expect(
      lastValueFrom(
        interceptor.intercept(ctx, {
          handle: () =>
            throwError(
              () =>
                new HttpException(
                  { message: 'bad Bearer my-secret-jwt', apiKey: 'raw-key' },
                  HttpStatus.BAD_REQUEST,
                ),
            ),
        }),
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.BAD_REQUEST,
      response: {
        message: `bad Bearer ${REDACTED}`,
        apiKey: REDACTED,
      },
    });

    await expect(
      lastValueFrom(
        interceptor.intercept(ctx, {
          handle: () =>
            throwError(
              () => new Error('upstream failed with eval_mcp_abc123_secret'),
            ),
        }),
      ),
    ).rejects.toThrow(`upstream failed with ${REDACTED}`);

    const thrownStr = jest.fn(() =>
      throwError(() => 'raw string tok_admin_secret_123'),
    );
    await expect(
      lastValueFrom(interceptor.intercept(ctx, { handle: thrownStr })),
    ).rejects.toThrow(`raw string ${REDACTED}`);
  });
});
