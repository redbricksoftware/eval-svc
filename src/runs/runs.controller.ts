import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Sse,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Observable } from 'rxjs';
import { CreateCellOnRunDTO } from '@kineticflux/shared-dto/dist/eval/create-cell-on-run.dto';
import { RunsService } from './runs.service';
import { RunCellsService } from '../run-cells/run-cells.service';
import { SseEventBus } from '../sse/sse-event-bus';

@ApiTags('runs')
@Controller('runs')
export class RunsController {
  constructor(
    private readonly runsService: RunsService,
    private readonly runCellsService: RunCellsService,
    private readonly sseEventBus: SseEventBus,
  ) {}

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
    return this.runCellsService.addCellAndRun(runId, body.provider, body.modelId);
  }

  @Sse(':id/events')
  @ApiOperation({ summary: 'SSE stream for run events' })
  events(@Param('id') id: string): Observable<MessageEvent> {
    return this.sseEventBus.subscribe(id);
  }
}
