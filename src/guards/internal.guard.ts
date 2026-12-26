import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { AiExecutionContext } from '@nestjs/ai';
import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Liveness/readiness endpoints that answer WITHOUT the internal token.
 *
 * Orchestrator health probes (k8s kubelet, load balancers) and svc's System
 * Health board do not — and must not be required to — carry
 * `EVAL_INTERNAL_TOKEN`. A guarded readiness endpoint fails every probe: the
 * board shows eval-svc "down" while it is running, and in production the pod
 * never reaches Ready. These routes expose no sensitive data (`{ status: 'ok' }`)
 * and mirror token-svc, whose `/healthz` + `/readyz` are public.
 *
 * /healthz, /health, /readyz are unauthenticated by design (liveness/readiness
 * probes). /health echoes { service, timestamp } — trivial info disclosure,
 * acceptable behind network isolation. /readyz correctly suppresses DB error
 * detail.
 */
// The bare health route names (HealthController is mounted at `@Controller()`
// so the live paths are exactly `/healthz`, `/health`, `/readyz`).
const PUBLIC_HEALTH_NAMES = ['healthz', 'health', 'readyz'] as const;

/**
 * eval-svc-01-F1: anchor the auth bypass to the KNOWN health routes rather than
 * a free-form `path.endsWith('/health')` over the whole URL. The old endsWith
 * also matched any data route ending in those segments (e.g. `/test-cases/health`)
 * and removed the guard's safety margin against a future sub-resource named
 * `health`. We still tolerate a single configured global prefix (eval-svc-15's
 * intent — `app.setGlobalPrefix` or a proxy path prefix) via EVAL_GLOBAL_PREFIX,
 * but only that one explicit segment, not arbitrary nesting.
 */
const WEBHOOK_TRIGGER_RE =
  /^\/webhooks\/test-cases\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/trigger$/i;

function stripGlobalPrefix(path: string): string {
  const normalized =
    path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  const prefix = (process.env.EVAL_GLOBAL_PREFIX ?? '')
    .replace(/^\/+|\/+$/g, '')
    .trim();
  return prefix !== '' && normalized.startsWith(`/${prefix}/`)
    ? normalized.slice(prefix.length + 1)
    : normalized;
}

function isWebhookTriggerPath(path: string, method?: string): boolean {
  if ((method ?? '').toUpperCase() !== 'POST') return false;
  return WEBHOOK_TRIGGER_RE.test(stripGlobalPrefix(path));
}

function isMcpEndpointPath(path: string): boolean {
  if (process.env.EVAL_MCP_ENABLED !== 'true') return false;
  if (path.includes('..') || /%2e/i.test(path)) return false;
  const stripped = stripGlobalPrefix(path);
  if (stripped === '/v1/mcp') return true;
  if (
    stripped === '/.well-known/oauth-protected-resource' ||
    stripped.startsWith('/.well-known/oauth-protected-resource/')
  ) {
    return true;
  }
  const normalized =
    path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  return (
    normalized === '/.well-known/oauth-protected-resource' ||
    normalized.startsWith('/.well-known/oauth-protected-resource/')
  );
}

function isPublicHealthPath(path: string): boolean {
  // Normalize: strip a single trailing slash (but keep root "/").
  const normalized =
    path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  const prefix = (process.env.EVAL_GLOBAL_PREFIX ?? '')
    .replace(/^\/+|\/+$/g, '')
    .trim();
  return PUBLIC_HEALTH_NAMES.some((name) => {
    if (normalized === `/${name}`) return true;
    return prefix !== '' && normalized === `/${prefix}/${name}`;
  });
}

/**
 * Guards all eval-svc endpoints except the public health probes above.
 *
 * Validates `Authorization: Bearer <EVAL_INTERNAL_TOKEN>` header. The token is
 * a shared secret set via the `EVAL_INTERNAL_TOKEN` env var. Only the svc proxy
 * is expected to call eval-svc directly — the browser goes through svc.
 *
 * Fails closed when `EVAL_INTERNAL_TOKEN` is unset — in EVERY environment, not
 * just production. The previous dev relaxation (allow-all on unset) left an
 * unauthenticated surface whenever the env var was missing locally; load
 * `EVAL_INTERNAL_TOKEN` from `.env` or the process environment.
 *
 * See: meta/docs/superpowers/specs/2026-05-22-eval-svc-ui-design.md §4
 */
@Injectable()
export class InternalGuard implements CanActivate {
  private readonly logger = new Logger(InternalGuard.name);

  canActivate(context: ExecutionContext): boolean {
    if (context.getType<string>() === 'ai') {
      const callCtx = AiExecutionContext.create(context).getContext();
      if (!callCtx.scopes?.includes('internal')) {
        throw new UnauthorizedException('Internal scope required for AI tool');
      }
      return true;
    }

    if (context.getType<string>() === 'mcp') {
      if (process.env.EVAL_MCP_ENABLED !== 'true') {
        throw new UnauthorizedException('MCP is disabled');
      }
      // Every MCP tool class enforces EvalMcpScopeGuard (fail-closed).
      return true;
    }

    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
      url?: string;
      method?: string;
    }>();

    // Health probes, webhook triggers (authenticated inside WebhookTriggerController),
    // and MCP endpoints when enabled (authenticated by McpAuthGate / EvalMcpScopeGuard)
    // bypass InternalGuard.
    const path = (request.url ?? '').split('?')[0];
    if (isPublicHealthPath(path)) return true;
    if (isWebhookTriggerPath(path, request.method)) return true;
    if (isMcpEndpointPath(path)) return true;

    const expectedToken = process.env['EVAL_INTERNAL_TOKEN'];

    if (!expectedToken) {
      this.logger.error(
        'EVAL_INTERNAL_TOKEN is not configured — rejecting all requests',
      );
      throw new UnauthorizedException('EVAL_INTERNAL_TOKEN not configured');
    }

    const authHeader = request.headers['authorization'];
    const token = Array.isArray(authHeader) ? authHeader[0] : authHeader;

    if (!token || !token.startsWith('Bearer ')) {
      throw new UnauthorizedException(
        'Missing or malformed Authorization header',
      );
    }

    const provided = token.slice('Bearer '.length);

    // EVALSVC-SEC-009: compare fixed-length SHA-256 digests, not the raw token
    // buffers. The prior `expectedBuf.length !== providedBuf.length` short-circuit
    // (required because timingSafeEqual throws on unequal-length inputs) made
    // response timing distinguish "wrong length" from "right length, wrong bytes",
    // leaking the exact byte-length of EVAL_INTERNAL_TOKEN. Digests are always 32
    // bytes, so the comparison is length-independent and constant-time. (SHA-256
    // collision resistance makes a false accept negligible; mirrors the MCP
    // registry's HMAC-digest compare.)
    const expectedDigest = createHash('sha256')
      .update(expectedToken, 'utf8')
      .digest();
    const providedDigest = createHash('sha256')
      .update(provided, 'utf8')
      .digest();
    if (!timingSafeEqual(expectedDigest, providedDigest)) {
      throw new UnauthorizedException('Invalid internal token');
    }

    return true;
  }
}
