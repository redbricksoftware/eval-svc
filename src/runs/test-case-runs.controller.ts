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
import { RunDTO } from '@kineticflux/shared-dto/eval/run.dto';
import { RunsService } from './runs.service.js';
import { UserIdHeaderPipe } from '../guards/user-id-header.pipe.js';

const userIdPipe = new UserIdHeaderPipe();

@ApiTags('test-cases')
@ApiHeader({
  name: 'X-Kf-User-Id',
  description:
    'Caller user ID set by svc proxy (svc no longer forwards Cookie; sends X-Kf-User-Id instead)',
  required: false,
})
@Controller('test-cases')
export class TestCaseRunsController {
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
    const userId = userIdPipe.transform(rawUserId);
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
  @ApiOkResponse({ type: RunDTO })
  getLatestRun(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.runsService.getLatestForTestCase(id);
  }
}
