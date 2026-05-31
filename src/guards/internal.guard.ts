import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';

/**
 * Guards all eval-svc endpoints.
 *
 * Validates `Authorization: Bearer <EVAL_INTERNAL_TOKEN>` header. The token is
 * a shared secret set via the `EVAL_INTERNAL_TOKEN` env var. Only the svc proxy
 * is expected to call eval-svc directly — the browser goes through svc.
 *
 * Fails closed when `EVAL_INTERNAL_TOKEN` is unset — in EVERY environment, not
 * just production. The previous dev relaxation (allow-all on unset) left an
 * unauthenticated surface whenever the env var was missing locally; the
 * `start:dev` script now exports a known dev token so local dev still works.
 *
 * See: meta/docs/superpowers/specs/2026-05-22-eval-svc-ui-design.md §4
 */
@Injectable()
export class InternalGuard implements CanActivate {
  private readonly logger = new Logger(InternalGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const expectedToken = process.env['EVAL_INTERNAL_TOKEN'];

    if (!expectedToken) {
      this.logger.error(
        'EVAL_INTERNAL_TOKEN is not configured — rejecting all requests',
      );
      throw new UnauthorizedException('EVAL_INTERNAL_TOKEN not configured');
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
