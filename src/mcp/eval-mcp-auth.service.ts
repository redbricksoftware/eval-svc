import { Inject, Injectable, Optional } from '@nestjs/common';
import type { AuthInfo } from '@modelcontextprotocol/server';
import type { McpServing, McpTokenVerifier } from '@nestjs/mcp';
import { createHash, timingSafeEqual } from 'node:crypto';
import { JwksJwtVerifier } from './jwks-jwt.verifier.js';
import {
  MCP_AUTH_VALIDATOR,
  type McpAuthValidator,
  type McpPrincipal,
  type McpRequestLike,
} from './mcp-auth.types.js';
import { EvalApiKeyService } from './services/eval-api-key.service.js';

export const JWKS_JWT_VERIFIER = Symbol('JWKS_JWT_VERIFIER');
export const MCP_OAUTH_RESOURCE_TOKEN = Symbol('MCP_OAUTH_RESOURCE_TOKEN');

export type McpAuthMode = 'auto' | 'custom' | 'oauth' | 'standalone';

const NON_JWT_TTL_SECONDS = 300;

function extractBearerFromHeaders(
  headers: Record<string, string | string[] | undefined> | undefined,
): string | null {
  if (!headers) return null;
  let raw: string | string[] | undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'authorization') {
      raw = v;
      break;
    }
  }
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (!header || !/^bearer\s+/i.test(header)) return null;
  const token = header.replace(/^bearer\s+/i, '').trim();
  return token.length > 0 ? token : null;
}

function constantTimeEquals(a: string, b: string): boolean {
  const digestA = createHash('sha256').update(a, 'utf8').digest();
  const digestB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(digestA, digestB);
}

function getAuthMode(): McpAuthMode | 'invalid' {
  const raw = (process.env.MCP_AUTH_MODE ?? 'auto').trim().toLowerCase();
  if (raw === '') return 'auto';
  if (
    raw === 'custom' ||
    raw === 'oauth' ||
    raw === 'standalone' ||
    raw === 'auto'
  ) {
    return raw;
  }
  return 'invalid';
}

function clampReadOnly(result: AuthResult): AuthResult {
  if (process.env.MCP_EVAL_READONLY !== 'true') {
    return result;
  }
  const readOnlyScopes = new Set<string>();
  if (result.principal.scopes.has('eval:read')) {
    readOnlyScopes.add('eval:read');
  }
  return {
    ...result,
    principal: {
      ...result.principal,
      role: 'viewer',
      scopes: readOnlyScopes,
    },
  };
}

function isMcpPrincipal(value: unknown): value is McpPrincipal {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Partial<McpPrincipal>;
  return (
    typeof v.actorId === 'string' &&
    typeof v.authMode === 'string' &&
    typeof v.role === 'string' &&
    v.scopes instanceof Set
  );
}

interface AuthResult {
  principal: McpPrincipal;
  expiresAt: number;
}

@Injectable()
export class EvalMcpAuthService implements McpTokenVerifier {
  private constructedVerifier: JwksJwtVerifier | null = null;
  private constructedVerifierKey: string | null = null;

  constructor(
    @Optional()
    @Inject(MCP_AUTH_VALIDATOR)
    private readonly customValidator?: McpAuthValidator,
    @Optional()
    private readonly apiKeys?: EvalApiKeyService,
    @Optional()
    @Inject(JWKS_JWT_VERIFIER)
    private readonly injectedJwtVerifier?: JwksJwtVerifier,
    @Optional()
    @Inject(MCP_OAUTH_RESOURCE_TOKEN)
    private readonly configuredResource?: string,
  ) {}

  async verifyAccessToken(token: string): Promise<AuthInfo | null> {
    if (!token || typeof token !== 'string') {
      return null;
    }
    const req: McpRequestLike = {
      headers: { authorization: `Bearer ${token}` },
    };
    const result = await this.authenticateInternal(req, token);
    if (!result) return null;

    const resourceStr = (
      this.configuredResource ?? process.env.MCP_OAUTH_RESOURCE
    )?.trim();
    let resource: URL | undefined;
    if (resourceStr && URL.canParse(resourceStr)) {
      resource = new URL(resourceStr);
    }

    return {
      token,
      clientId: result.principal.actorId,
      scopes: [...result.principal.scopes],
      expiresAt: result.expiresAt,
      ...(resource ? { resource } : {}),
      extra: { principal: result.principal },
    };
  }

  async authenticateRequest(
    req: McpRequestLike | undefined,
  ): Promise<McpPrincipal | null> {
    if (!req) return null;
    if (isMcpPrincipal(req.mcpPrincipal)) {
      return req.mcpPrincipal;
    }
    const token = extractBearerFromHeaders(req.headers);
    const result = await this.authenticateInternal(req, token);
    if (!result) return null;
    req.mcpPrincipal = result.principal;
    return result.principal;
  }

  async resolvePrincipalForServing(
    serving: McpServing,
  ): Promise<McpPrincipal | null> {
    const extraPrincipal = serving.authInfo?.extra?.principal;
    if (isMcpPrincipal(extraPrincipal)) {
      return extraPrincipal;
    }

    if (serving.request && typeof serving.request === 'object') {
      const principal = await this.authenticateRequest(serving.request);
      if (principal) return principal;
    }

    if (serving.requestInfo) {
      const headers: Record<string, string> = {};
      serving.requestInfo.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const reqLike: McpRequestLike = {
        headers,
        url: serving.requestInfo.url,
        method: serving.requestInfo.method,
      };
      return this.authenticateRequest(reqLike);
    }

    return null;
  }

  private async authenticateInternal(
    req: McpRequestLike,
    bearerToken: string | null,
  ): Promise<AuthResult | null> {
    const mode = getAuthMode();
    let result: AuthResult | null = null;

    switch (mode) {
      case 'invalid':
        return null;
      case 'custom':
        result = await this.tryCustomValidator(req);
        break;
      case 'oauth':
        result = bearerToken ? await this.tryOAuthJwt(bearerToken) : null;
        break;
      case 'standalone':
        result = bearerToken ? await this.tryStandalone(bearerToken) : null;
        break;
      case 'auto': {
        if (this.customValidator) {
          const custom = await this.tryCustomValidator(req);
          if (custom) {
            result = custom;
            break;
          }
        }
        if (
          bearerToken &&
          this.getJwtVerifier() &&
          JwksJwtVerifier.looksLikeJwt(bearerToken)
        ) {
          const oauth = await this.tryOAuthJwt(bearerToken);
          if (oauth) {
            result = oauth;
            break;
          }
        }
        if (bearerToken) {
          result = await this.tryStandalone(bearerToken);
        }
        break;
      }
    }

    return result ? clampReadOnly(result) : null;
  }

  private async tryCustomValidator(
    req: McpRequestLike,
  ): Promise<AuthResult | null> {
    if (!this.customValidator) return null;
    const principal = await this.customValidator.validate(req);
    if (!principal || !isMcpPrincipal(principal)) return null;
    return {
      principal,
      expiresAt: Math.floor(Date.now() / 1000) + NON_JWT_TTL_SECONDS,
    };
  }

  private async tryOAuthJwt(token: string): Promise<AuthResult | null> {
    const verifier = this.getJwtVerifier();
    if (!verifier) return null;
    const result = await verifier.verify(token);
    if (!result) return null;
    return {
      principal: result.principal,
      expiresAt: result.expiresAt,
    };
  }

  private async tryStandalone(token: string): Promise<AuthResult | null> {
    const expiresAt = Math.floor(Date.now() / 1000) + NON_JWT_TTL_SECONDS;

    if (token.startsWith('eval_mcp_')) {
      if (!this.apiKeys) return null;
      const verified = await this.apiKeys.verify(token);
      if (!verified) return null;
      return {
        principal: {
          actorId: `apiKey:${verified.id}`,
          authMode: 'api_key',
          role: verified.role,
          scopes: new Set(verified.scopes),
          apiKeyId: verified.id,
        },
        expiresAt,
      };
    }

    const internalToken = process.env.EVAL_INTERNAL_TOKEN;
    if (internalToken && constantTimeEquals(internalToken, token)) {
      const readOnly = process.env.MCP_EVAL_READONLY === 'true';
      const scopes = readOnly
        ? ['eval:read']
        : ['eval:read', 'eval:write', 'eval:admin'];
      return {
        principal: {
          actorId: 'internal-token',
          authMode: 'api_key',
          role: readOnly ? 'viewer' : 'admin',
          scopes: new Set(scopes),
        },
        expiresAt,
      };
    }

    return null;
  }

  private getJwtVerifier(): JwksJwtVerifier | null {
    if (this.injectedJwtVerifier) {
      return this.injectedJwtVerifier;
    }
    const issuer = process.env.MCP_OAUTH_ISSUER?.trim();
    if (!issuer) return null;

    const audience = process.env.MCP_OAUTH_AUDIENCE?.trim() || undefined;
    const resource = process.env.MCP_OAUTH_RESOURCE?.trim() || undefined;
    const jwksUri = process.env.MCP_OAUTH_JWKS_URI?.trim() || undefined;
    const scopesClaim = process.env.MCP_OAUTH_SCOPES_CLAIM?.trim() || undefined;
    const roleClaim = process.env.MCP_OAUTH_ROLE_CLAIM?.trim() || undefined;

    const cacheKey = JSON.stringify({
      issuer,
      audience,
      resource,
      jwksUri,
      scopesClaim,
      roleClaim,
    });
    if (this.constructedVerifier && this.constructedVerifierKey === cacheKey) {
      return this.constructedVerifier;
    }

    this.constructedVerifier = new JwksJwtVerifier({
      issuer,
      audience,
      resource,
      jwksUri,
      scopesClaim,
      roleClaim,
    });
    this.constructedVerifierKey = cacheKey;
    return this.constructedVerifier;
  }
}
