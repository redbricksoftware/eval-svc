import {
  Body,
  Controller,
  Get,
  Logger,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Sse,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Observable, finalize, tap } from 'rxjs';
import { CreateCellOnRunDTO } from '@kineticflux/shared-dto/eval/create-cell-on-run.dto';
import { RunsService } from './runs.service.js';
import { RunCellsService } from '../run-cells/run-cells.service.js';
import { SseEventBus } from '../sse/sse-event-bus.js';

@ApiTags('runs')
@Controller('runs')
export class RunsController {
  private readonly log = new Logger(RunsController.name);

  constructor(
    private readonly runsService: RunsService,
    private readonly runCellsService: RunCellsService,
    private readonly sseEventBus: SseEventBus,
  ) {}

  // NOTE: declared BEFORE @Get(':id') so the static `/runs/latest` segment wins
  // route matching over the `:id` param route (Express matches in declaration
  // order within a controller). Without this ordering, `latest` would be parsed
  // as a run id and rejected by ParseUUIDPipe.
  @Get('latest')
  @ApiOperation({
    summary:
      'Batch: latest run per test case (eliminates the per-row N+1 on the list page)',
  })
  getLatestForTestCases(@Query('testCaseIds') testCaseIds: string | undefined) {
    const ids = (testCaseIds ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return this.runsService.getLatestForTestCases(ids);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a run by id' })
  getById(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.runsService.getById(id);
  }

  @Get(':id/cells')
  @ApiOperation({ summary: 'Get cells for a run' })
  getCells(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query('status') status: string | undefined,
    @Query('provider') provider: string | undefined,
    @Query('modelId') modelId: string | undefined,
  ) {
    return this.runCellsService.listForRun(id, { status, provider, modelId });
  }

  @Get(':id/cells/:cellId')
  @ApiOperation({ summary: 'Get a specific run cell' })
  getCell(
    @Param('id', new ParseUUIDPipe()) _runId: string,
    @Param('cellId', new ParseUUIDPipe()) cellId: string,
  ) {
    return this.runCellsService.getById(cellId);
  }

  @Post(':id/cells/:cellId/rerun')
  @ApiOperation({ summary: 'Re-run a specific cell' })
  rerunCell(
    @Param('id', new ParseUUIDPipe()) _runId: string,
    @Param('cellId', new ParseUUIDPipe()) cellId: string,
  ) {
    return this.runCellsService.rerun(cellId);
  }

  @Post(':id/cells')
  @ApiOperation({ summary: 'Add a new cell to an existing run and enqueue it' })
  addCell(
    @Param('id', new ParseUUIDPipe()) runId: string,
    @Body() body: CreateCellOnRunDTO,
  ) {
    return this.runCellsService.addCellAndRun(
      runId,
      body.provider,
      body.modelId,
    );
  }

  @Sse(':id/events')
  @ApiOperation({ summary: 'SSE stream for run events' })
  events(@Param('id') id: string): Observable<MessageEvent> {
    this.log.debug(`[SSE] @Sse endpoint hit runId=${id}`);
    return this.sseEventBus.subscribe(id).pipe(
      tap({
        subscribe: () => this.log.debug(`[SSE] @Sse subscribed runId=${id}`),
        next: (ev) =>
          this.log.debug(`[SSE] @Sse wire-frame runId=${id} type=${ev.type}`),
      }),
      finalize(() => this.log.debug(`[SSE] @Sse finalized runId=${id}`)),
    );
  }
}
