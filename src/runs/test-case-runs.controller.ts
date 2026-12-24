import {
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { parseLimitParam } from '../common/parse-limit-param.js';
import {
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { RunDTO } from '@redbricksoftware/eval-svc-shared-dto/eval/run.dto';
import { RunsService } from './runs.service.js';
import { UserIdHeaderPipe } from '../guards/user-id-header.pipe.js';

@ApiTags('test-cases')
@ApiHeader({
  name: 'X-Kf-User-Id',
  description:
    'Caller user ID set by svc proxy (svc no longer forwards Cookie; sends X-Kf-User-Id instead)',
  required: false,
})
@Controller('test-cases')
export class TestCaseRunsController {
  // L-F2: scoped to the controller instance (not a module-level singleton).
  // NestJS's `@Headers()` decorator has no pipe-application overload (unlike
  // `@Param`/`@Query`/`@Body`), so the declarative `@Headers(name, Pipe)` form
  // isn't available here — the transform stays an explicit call in the
  // handler body, just no longer leaking a shared instance into module scope.
  private readonly userIdPipe = new UserIdHeaderPipe();

  constructor(private readonly runsService: RunsService) {}

  @Post(':id/run')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Kick off a run for this test case' })
  async run(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('x-kf-user-id') rawUserId: string | undefined,
  ): Promise<{ runId: string }> {
    // IDs are UUID v7 (time-ordered). ParseUUIDPipe() with no version option
    // accepts any RFC-4122 version including v7 — do NOT add { version: '4' }.
    const userId = this.userIdPipe.transform(rawUserId);
    return this.runsService.createForTestCase(id, userId);
  }

  @Get(':id/runs')
  @ApiOperation({ summary: 'Paginated run history for this test case' })
  listRuns(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
  ) {
    return this.runsService.listForTestCase(id, {
      // EVALSVC-BUG-015 / SEC-013: the old `limit ? Number(limit) : undefined`
      // turned `?limit=abc` into NaN, which survived the service's `?? 20` and
      // Math.min/Math.max clamp and reached TypeORM's `.take(NaN)` → 500.
      // parseLimitParam 400s a non-integer up front.
      limit: parseLimitParam(limit),
      cursor: cursor || undefined,
    });
  }

  @Get(':id/runs/latest')
  @ApiOperation({ summary: 'Get the latest run for this test case' })
  // L-F3: getLatestForTestCase resolves RunDTO | null — no runs yet is a real,
  // common state (a freshly-created test case), not an error. Kept as 200
  // rather than 204: eval-svc-ui's useLatestRunForTestCase hook reads
  // `res.data` expecting a literal `null` for "no runs"; a 204 empty body
  // would hand axios callers `''` instead (data-shape regression for every
  // out-of-scope consumer). @ApiOkResponse's `type` can't express the union,
  // so the description says so explicitly instead of silently overclaiming a
  // body that isn't always there.
  @ApiOkResponse({
    type: RunDTO,
    description:
      'The most recent run for this test case, or `null` (still HTTP 200) when no runs exist yet.',
  })
  getLatestRun(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.runsService.getLatestForTestCase(id);
  }
}
