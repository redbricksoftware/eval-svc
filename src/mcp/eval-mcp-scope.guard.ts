import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { McpExecutionContext } from '@nestjs/mcp';
import { EvalMcpAuthService } from './eval-mcp-auth.service.js';
import {
  EVAL_TOOL_SCOPE_REGISTRY,
  MCP_REQUIRED_SCOPES_KEY,
  isPrincipalAuthorizedForScopes,
  type EvalMcpScope,
  type McpPrincipal,
  type McpRequestLike,
} from './mcp-auth.types.js';

@Injectable()
export class EvalMcpScopeGuard implements CanActivate {
  constructor(
    private readonly authService: EvalMcpAuthService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const type = context.getType<string>();

    if (type === 'mcp') {
      const mcpCtx = McpExecutionContext.create(context);
      const req = mcpCtx.getRequest<McpRequestLike>();
      const principal = await this.resolveMcpPrincipal(mcpCtx, req);
      if (!principal) {
        throw new UnauthorizedException('MCP authentication required');
      }
      if (req) {
        req.mcpPrincipal = principal;
      }

      const toolName = mcpCtx.getName();
      if (!toolName) {
        throw new ForbiddenException('Unknown MCP tool');
      }

      const registryScopes = EVAL_TOOL_SCOPE_REGISTRY.get(toolName);
      if (!registryScopes || registryScopes.length === 0) {
        throw new ForbiddenException(
          `MCP tool "${toolName}" is not registered in the scope policy`,
        );
      }

      const decoratorScopes = this.reflector.getAllAndOverride<
        readonly EvalMcpScope[] | undefined
      >(MCP_REQUIRED_SCOPES_KEY, [context.getHandler(), context.getClass()]);
      const requiredScopes =
        decoratorScopes && decoratorScopes.length > 0
          ? decoratorScopes
          : registryScopes;

      if (
        !isPrincipalAuthorizedForScopes(principal, requiredScopes) ||
        !isPrincipalAuthorizedForScopes(principal, registryScopes)
      ) {
        throw new ForbiddenException(
          `Insufficient scope for MCP tool "${toolName}"`,
        );
      }

      return true;
    }

    if (type === 'http') {
      const req = context.switchToHttp().getRequest<McpRequestLike>();
      const principal = await this.authService.authenticateRequest(req);
      if (!principal) {
        throw new UnauthorizedException('MCP authentication required');
      }
      req.mcpPrincipal = principal;
      return true;
    }

    throw new UnauthorizedException(`Unsupported execution context: ${type}`);
  }

  private async resolveMcpPrincipal(
    mcpCtx: McpExecutionContext,
    req: McpRequestLike | undefined,
  ): Promise<McpPrincipal | null> {
    const authInfo = mcpCtx.getAuthInfo();
    const extraPrincipal = authInfo?.extra?.principal;
    if (
      typeof extraPrincipal === 'object' &&
      extraPrincipal !== null &&
      'scopes' in extraPrincipal &&
      extraPrincipal.scopes instanceof Set
    ) {
      return extraPrincipal as McpPrincipal;
    }

    if (req?.mcpPrincipal) {
      return req.mcpPrincipal;
    }

    if (req) {
      const fromReq = await this.authService.authenticateRequest(req);
      if (fromReq) return fromReq;
    }

    const innerCtx = mcpCtx.getContext<McpRequestLike>();
    if (innerCtx.requestInfo) {
      const headers: Record<string, string> = {};
      innerCtx.requestInfo.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      return this.authService.authenticateRequest({
        headers,
        url: innerCtx.requestInfo.url,
        method: innerCtx.requestInfo.method,
      });
    }

    return null;
  }
}
