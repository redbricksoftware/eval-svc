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
import {
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { RunDTO } from '@kineticflux/shared-dto/dist/eval/run.dto';
import { RunsService } from './runs.service';

@ApiTags('test-cases')
@ApiHeader({
  name: 'x-user-id',
  description: 'User ID forwarded by svc proxy from JWT',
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
    @Headers('x-user-id') userId: string | undefined,
  ): Promise<{ runId: string }> {
    return this.runsService.createForTestCase(id, userId ?? null);
  }

  @Get(':id/runs')
  @ApiOperation({ summary: 'Paginated run history for this test case' })
  listRuns(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
  ) {
    return this.runsService.listForTestCase(id, {
      limit: limit ? Number(limit) : undefined,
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
