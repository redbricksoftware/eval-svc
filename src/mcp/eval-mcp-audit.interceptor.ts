import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { McpExecutionContext } from '@nestjs/mcp';
import { Observable, catchError, map, throwError } from 'rxjs';
import type { McpPrincipal, McpRequestLike } from './mcp-auth.types.js';
import {
  redactTokenPatterns,
  sanitizeMcpOutput,
} from './mcp-output-sanitizer.js';

@Injectable()
export class EvalMcpAuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger('EvalMcpAudit');

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType<string>() !== 'mcp') {
      return next.handle();
    }

    const startedAt = Date.now();
    const mcpCtx = McpExecutionContext.create(context);
    const tool = mcpCtx.getName() ?? 'unknown';
    const input = mcpCtx.getInput<unknown>();
    const dryRun =
      typeof input === 'object' &&
      input !== null &&
      (input as { dryRun?: unknown }).dryRun === true;

    const req = mcpCtx.getRequest<McpRequestLike>();
    const authExtra = mcpCtx.getAuthInfo()?.extra?.principal as
      McpPrincipal | undefined;
    const principal = req?.mcpPrincipal ?? authExtra;

    const baseFields = {
      transport: 'mcp' as const,
      tool,
      actorId: principal?.actorId ?? 'anonymous',
      authMode: principal?.authMode ?? 'unknown',
      role: principal?.role ?? 'none',
      ...(principal?.apiKeyId ? { apiKeyId: principal.apiKeyId } : {}),
      dryRun,
    };

    return next.handle().pipe(
      map((result: unknown) => {
        const sanitized = sanitizeMcpOutput(result);
        this.logger.log({
          msg: 'mcp.tool.call',
          ...baseFields,
          ok: true,
          durationMs: Date.now() - startedAt,
        });
        return sanitized;
      }),
      catchError((err: unknown) => {
        const message =
          err instanceof Error
            ? redactTokenPatterns(err.message)
            : typeof err === 'string'
              ? redactTokenPatterns(err)
              : 'error';
        this.logger.warn({
          msg: 'mcp.tool.call',
          ...baseFields,
          ok: false,
          durationMs: Date.now() - startedAt,
          error: message,
        });
        if (err instanceof HttpException) {
          const resp = err.getResponse();
          const safeResp =
            typeof resp === 'string'
              ? redactTokenPatterns(resp)
              : sanitizeMcpOutput(resp);
          return throwError(
            () =>
              new HttpException(
                safeResp as string | Record<string, unknown>,
                err.getStatus(),
              ),
          );
        }
        if (err instanceof Error) {
          const safeErr = new Error(message);
          safeErr.name = err.name;
          return throwError(() => safeErr);
        }
        return throwError(() => new Error(message));
      }),
    );
  }
}
