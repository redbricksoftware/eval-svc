import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import { validate as isUuid } from 'uuid';

/**
 * Validates the `X-Kf-User-Id` header before it is written to the DB as an
 * attribution field (triggeredByUserId, createdBy, updatedBy). Trust rests
 * entirely on the InternalGuard token gating who can call — attribution is
 * only as trustworthy as the svc proxy that sets the header. This pipe adds
 * a shape/UUID validation layer so an arbitrary string can never slip into
 * the DB even within the already-trusted internal-token boundary.
 *
 * svc no longer forwards the browser Cookie to eval-svc; it now sends the
 * caller identity in `X-Kf-User-Id` (the route is PLATFORM_ADMIN-gated at
 * the svc proxy, so eval-svc trusts svc for authz — the header is needed
 * only for attribution / audit).
 *
 * - Valid UUID → returned as-is.
 * - Missing / empty string → returns null (not an error; anonymous calls are
 *   allowed when the proxy has no user context, e.g. scheduled runs).
 * - Non-UUID non-empty string → throws 400 BadRequestException.
 */
@Injectable()
export class UserIdHeaderPipe implements PipeTransform<
  string | undefined,
  string | null
> {
  transform(value: string | undefined): string | null {
    if (value === undefined || value === '') return null;
    if (!isUuid(value))
      throw new BadRequestException('X-Kf-User-Id must be a valid UUID');
    return value;
  }
}
