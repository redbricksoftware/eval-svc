import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Logger,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Post,
  Query,
  Sse,
} from '@nestjs/common';
import { validate as uuidValidate } from 'uuid';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Observable, finalize, tap } from 'rxjs';
import { CreateCellOnRunDTO } from '@redbricksoftware/eval-svc-shared-dto/eval/create-cell-on-run.dto';
import { EvalRunStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-status.enum';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-cell-status.enum';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { RunsService } from './runs.service.js';
import { RunCellsService } from '../run-cells/run-cells.service.js';
import { SseEventBus, type SseEvent } from '../sse/sse-event-bus.js';
import { SSE_EVENT } from '../sse/sse-event-names.js';

const TERMINAL_RUN_STATUSES: ReadonlySet<EvalRunStatusENUM> = new Set([
  EvalRunStatusENUM.COMPLETED,
  EvalRunStatusENUM.FAILED,
  EvalRunStatusENUM.ABORTED,
]);

// EVALSVC-SEC-005: cap the /runs/latest batch so a caller cannot build an
// arbitrarily large `testCaseId IN (...)` clause. The list page fetches one
// page of test cases at a time (<=100), so 200 is a comfortable ceiling.
const MAX_LATEST_BATCH_IDS = 200;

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
    // EVALSVC-BUG-012 / SEC-005: validate + bound the batch input like every
    // other run route. Without this, a non-UUID id reached a `uuid IN (...)`
    // clause and raised a Postgres 22P02 cast error → unhandled 500, and an
    // unbounded list produced an arbitrarily large IN clause. Reject both with
    // a 400 before touching the DB.
    if (ids.length > MAX_LATEST_BATCH_IDS) {
      throw new BadRequestException(
        `too many testCaseIds (max ${MAX_LATEST_BATCH_IDS})`,
      );
    }
    for (const id of ids) {
      if (!uuidValidate(id)) {
        throw new BadRequestException(`invalid testCaseId '${id}'`);
      }
    }
    return this.runsService.getLatestForTestCases(ids);
  }

  // IDs are UUID v7 (time-ordered). ParseUUIDPipe() with no version option
  // accepts any RFC-4122 version including v7 — do NOT add { version: '4' }.
  @Get(':id')
  @ApiOperation({ summary: 'Get a run by id' })
  getById(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.runsService.getById(id);
  }

  @Get(':id/cells')
  @ApiOperation({ summary: 'Get cells for a run' })
  getCells(
    @Param('id', new ParseUUIDPipe()) id: string,
    // eval-svc-04-F8: validate the filter params against their enums so an
    // unknown value (?status=garbage) 400s rather than silently returning an
    // empty result set and masking a client bug. `optional: true` keeps the
    // params optional (absent = no filter).
    @Query(
      'status',
      new ParseEnumPipe(EvalRunCellStatusENUM, { optional: true }),
    )
    status: EvalRunCellStatusENUM | undefined,
    @Query('provider', new ParseEnumPipe(EvalProviderENUM, { optional: true }))
    provider: EvalProviderENUM | undefined,
    @Query('modelId') modelId: string | undefined,
  ) {
    return this.runCellsService.listForRun(id, { status, provider, modelId });
  }

  @Get(':id/cells/:cellId')
  @ApiOperation({ summary: 'Get a specific run cell' })
  getCell(
    @Param('id', new ParseUUIDPipe()) runId: string,
    @Param('cellId', new ParseUUIDPipe()) cellId: string,
  ) {
    // L2: scope by the :id (runId) path param — previously ignored, which let a
    // cell from another run be fetched through this run's URL.
    return this.runCellsService.getById(cellId, runId);
  }

  @Post(':id/cells/:cellId/rerun')
  @ApiOperation({ summary: 'Re-run a specific cell' })
  rerunCell(
    @Param('id', new ParseUUIDPipe()) runId: string,
    @Param('cellId', new ParseUUIDPipe()) cellId: string,
  ) {
    // L2: scope by the :id (runId) path param so a mismatched run can't re-run
    // another run's cell.
    return this.runCellsService.rerun(cellId, runId);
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
  // eval-svc-04-F2: validate the run id like every other run route. Without it,
  // an arbitrary string flowed into sseEventBus.subscribe() and created a
  // Subject keyed by that string, amplifying the leak surface with an unbounded
  // key space. A UUID shape bounds it.
  events(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Observable<MessageEvent> {
    this.log.debug(`[SSE] @Sse endpoint hit runId=${id}`);
    // M4: read the current run row and emit it as the first SSE frame, so a
    // client connecting AFTER the run finished (the in-process Subject is gone
    // by then) still learns the terminal status + final counters.
    //
    // EVALSVC-BUG-007: pass the snapshot PROMISE straight to subscribe() —
    // don't await it here (the old `from(...).pipe(switchMap(...))` deferred
    // the entire sseEventBus.subscribe() call, and thus the live subject
    // subscription, until after this DB read resolved). subscribe() now wires
    // the live subscription synchronously, before awaiting the snapshot, so a
    // run.completed published during this read is captured instead of
    // dropped.
    return this.sseEventBus.subscribe(id, this.buildSnapshot(id)).pipe(
      tap({
        subscribe: () => this.log.debug(`[SSE] @Sse subscribed runId=${id}`),
        next: (ev) =>
          this.log.debug(`[SSE] @Sse wire-frame runId=${id} type=${ev.type}`),
      }),
      finalize(() => this.log.debug(`[SSE] @Sse finalized runId=${id}`)),
    );
  }

  /**
   * M4: build the initial SSE snapshot frame from the current run row. A
   * terminal run is framed as `run.completed` (identical shape to the finalize
   * worker's live terminal event, so the client's terminal handler fires and
   * the stream auto-completes); an in-progress run is framed as `run.snapshot`
   * so the client can prime its counters without waiting for the next delta.
   */
  private async buildSnapshot(runId: string): Promise<SseEvent | undefined> {
    try {
      const run = await this.runsService.getById(runId);
      const terminal = TERMINAL_RUN_STATUSES.has(run.status);
      return {
        type: terminal ? SSE_EVENT.RUN_COMPLETED : SSE_EVENT.RUN_SNAPSHOT,
        data: {
          runId,
          status: run.status,
          totalCells: run.totalCells,
          completedCells: run.completedCells,
          passedCells: run.passedCells,
          failedCells: run.failedCells,
          erroredCells: run.erroredCells,
          totalCostUsd: run.totalCostUsd,
        },
      };
    } catch {
      // Unknown run id (or a transient read error): subscribe without a
      // snapshot so the stream still opens. The @Sse contract doesn't 404.
      return undefined;
    }
  }
}
