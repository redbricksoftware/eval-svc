import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'crypto';

/**
 * Guards all eval-svc endpoints.
 *
 * Validates `Authorization: Bearer <EVAL_INTERNAL_TOKEN>` header. The token is
 * a shared secret set via the `EVAL_INTERNAL_TOKEN` env var. Only the svc proxy
 * is expected to call eval-svc directly — the browser goes through svc.
 *
 * In development (no `NODE_ENV=production` or `EVAL_INTERNAL_TOKEN` unset),
 * requests are allowed through with a warning — matching the dev-only relaxation
 * pattern used by `listOllamaModels` SSRF blocklist in svc.
 *
 * See: meta/docs/superpowers/specs/2026-05-22-eval-svc-ui-design.md §4
 */
@Injectable()
export class InternalGuard implements CanActivate {
  private readonly logger = new Logger(InternalGuard.name);
  // Per-process flag: log the dev-mode warning once, not on every request.
  private static devWarningLogged = false;

  canActivate(context: ExecutionContext): boolean {
    const expectedToken = process.env['EVAL_INTERNAL_TOKEN'];
    const isProd = process.env['NODE_ENV'] === 'production';

    if (!expectedToken) {
      if (isProd) {
        this.logger.error(
          'EVAL_INTERNAL_TOKEN is not set in production — rejecting all requests',
        );
        throw new UnauthorizedException('Eval service not configured');
      }
      if (!InternalGuard.devWarningLogged) {
        this.logger.warn(
          'EVAL_INTERNAL_TOKEN is not set — allowing all requests in dev mode',
        );
        InternalGuard.devWarningLogged = true;
      }
      return true;
    }

    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | string[] | undefined>;
    }>();

    const authHeader = request.headers['authorization'];
    const token = Array.isArray(authHeader) ? authHeader[0] : authHeader;

    if (!token || !token.startsWith('Bearer ')) {
      throw new UnauthorizedException(
        'Missing or malformed Authorization header',
      );
    }

    const provided = token.slice('Bearer '.length);

    try {
      const expectedBuf = Buffer.from(expectedToken, 'utf8');
      const providedBuf = Buffer.from(provided, 'utf8');
      if (
        expectedBuf.length !== providedBuf.length ||
        !timingSafeEqual(expectedBuf, providedBuf)
      ) {
        throw new UnauthorizedException('Invalid internal token');
      }
    } catch (e) {
      if (e instanceof UnauthorizedException) throw e;
      throw new UnauthorizedException('Invalid internal token');
    }

    return true;
  }
}
