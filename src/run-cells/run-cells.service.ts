import {
  BadRequestException,
  ConflictException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, QueryFailedError, Repository } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';
import { RunCellDTO } from '../dto/run-cell.dto.js';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { RunCellEntity } from './entities/run-cell.entity.js';
import { RunEntity } from '../runs/entities/run.entity.js';
import {
  EvalCellQueueService,
  type CellJobPayload,
} from '../workers/eval-cell-queue.service.js';
import { RunsService } from '../runs/runs.service.js';
import { EvalRunStatusENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { DryRunCostGuard } from '../costCalculator/dry-run-cost-guard.js';
import {
  assertRunWithinCeiling,
  judgeFor,
} from '../costCalculator/estimate-run-cost.js';
import { withinQueueWait } from '../workers/queue-wait.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import { returningRows } from '../common/returning-rows.js';
import { TestCaseEntity } from '../test-cases/entities/test-case.entity.js';

// runcellsserv-1-2: the filter params come off the wire pre-validated by the
// controller's ParseEnumPipe, so type them AS their enums here (a compile-time
// boundary) rather than plain strings the service `as`-casts. `listForRun` also
// runtime-narrows them (defense-in-depth for any non-HTTP caller).
export interface ListForRunOpts {
  status?: EvalRunCellStatusENUM;
  provider?: EvalProviderENUM;
  modelId?: string;
}

// runcellsserv-1-3 / 1-5: Zod schema for the frozen `run.testCaseSnapshot`
// fields the add-cell and rerun paths validate against — the SAME source the
// worker executes from (eval-cell.worker's TestCaseSnapshotSchema). Validating
// (rather than blind-casting `unknown`) means snapshot drift surfaces as a clean
// 400, not a raw TypeError/500. Only the fields these paths need:
//   - models  → add-cell membership check (1-3)
//   - prompts, and what the judge reads → cost-ceiling estimate for the affected
//     model(s) (1-3 add, 1-5 rerun)
// Older/blank snapshots that predate a field parse to `[]`/`null` rather than
// throwing (prompts are nullish; models default to []).
const RunTestCaseSnapshotSchema = z.object({
  systemPrompt: z.string().nullish(),
  userPrompt: z.string().nullish(),
  inputData: z.string().nullish(),
  evalType: z.nativeEnum(EvalTypeENUM).nullish(),
  expectedJson: z.unknown().optional(),
  expectedText: z.string().nullish(),
  evalPrompt: z.string().nullish(),
  // Who grades the run. Missing in a run from before it was kept.
  judge: z
    .object({
      provider: z.nativeEnum(EvalProviderENUM),
      modelId: z.string(),
    })
    .optional(),
  models: z
    .array(
      z.object({
        provider: z.nativeEnum(EvalProviderENUM),
        modelId: z.string(),
      }),
    )
    .default([]),
  attachments: z
    .array(
      z.object({
        id: z.string(),
        sha256: z.string(),
        mimeType: z.string(),
        filename: z.string().optional(),
      }),
    )
    .optional()
    .default([]),
});
type RunTestCaseSnapshot = z.infer<typeof RunTestCaseSnapshotSchema>;

@Injectable()
export class RunCellsService {
  private readonly log = new Logger(RunCellsService.name);

  constructor(
    @InjectRepository(RunCellEntity)
    private readonly cells: Repository<RunCellEntity>,
    private readonly queueService: EvalCellQueueService,
    @Inject(forwardRef(() => RunsService))
    private readonly runsService: RunsService,
    private readonly costGuard: DryRunCostGuard,
    private readonly settings: EvalSettingsService,
    @Optional()
    @InjectRepository(TestCaseEntity)
    private readonly testCases?: Repository<TestCaseEntity>,
  ) {}

  /**
   * runcellsserv-1-3 / 1-5: parse the frozen snapshot the add-cell/rerun paths
   * validate against — the SAME `run.testCaseSnapshot` the worker executes from,
   * so add/rerun validation matches execution (even after the live test case's
   * models/prompts drift, or the test case is deleted). A drifted/non-object
   * snapshot yields a clean 400 instead of a raw cast/TypeError.
   */
  private parseSnapshot(runId: string, snapshot: unknown): RunTestCaseSnapshot {
    const parsed = RunTestCaseSnapshotSchema.safeParse(snapshot);
    if (!parsed.success) {
      throw new BadRequestException(
        `run ${runId} testCaseSnapshot is missing or malformed; cannot validate the request`,
      );
    }
    return parsed.data;
  }

  /**
   * L2: when `runId` is supplied, scope the lookup to that run so a cellId from
   * a DIFFERENT run isn't fetched through `GET /runs/:id/cells/:cellId`. A
   * mismatched runId yields 404 (the cell exists but not under that run).
   */
  async getById(id: string, runId?: string): Promise<RunCellDTO> {
    const cell = await this.cells.findOne({
      where: runId ? { id, runId } : { id },
    });
    if (!cell) throw new NotFoundException(`run cell ${id} not found`);
    return this.toDTO(cell);
  }

  async listForRun(
    runId: string,
    opts: ListForRunOpts = {},
  ): Promise<{ items: RunCellDTO[] }> {
    const where: FindOptionsWhere<RunCellEntity> = { runId };
    // runcellsserv-1-2: no `as`-cast. The controller's ParseEnumPipe already
    // 400s an unknown ?status/?provider; runtime-narrow here too so a non-HTTP
    // caller that bypasses the pipe still gets a clean 400 rather than a raw
    // Postgres 22P02 cast error on an out-of-enum literal.
    if (opts.status) {
      if (!Object.values(EvalRunCellStatusENUM).includes(opts.status)) {
        throw new BadRequestException(
          `invalid cell status filter '${opts.status}'`,
        );
      }
      where.status = opts.status;
    }
    if (opts.provider) {
      if (!Object.values(EvalProviderENUM).includes(opts.provider)) {
        throw new BadRequestException(
          `invalid provider filter '${opts.provider}'`,
        );
      }
      where.provider = opts.provider;
    }
    if (opts.modelId) where.modelId = opts.modelId;

    const cells = await this.cells.find({ where, order: { createdAt: 'ASC' } });
    return { items: cells.map((c) => this.toDTO(c)) };
  }

  async rerun(cellId: string, runId?: string): Promise<RunCellDTO> {
    // L2: scope by runId when supplied so a cell can't be re-run via a
    // mismatched run's path (POST /runs/:id/cells/:cellId/rerun).
    const cell = await this.cells.findOne({
      where: runId ? { id: cellId, runId } : { id: cellId },
    });
    if (!cell) throw new NotFoundException(`run cell ${cellId} not found`);

    // runcellsserv-1-5: enforce the hard cost ceiling on rerun too. Both
    // addCellAndRun and RunsService.createForTestCase pre-flight
    // assertRunWithinCeiling; without this the ceiling was bypassed entirely on
    // rerun. Estimate the single cell's model against `run.testCaseSnapshot` —
    // the SAME frozen source the worker executes from (runcellsserv-1-3) — and
    // do it BEFORE any row mutation so a would-be-over-ceiling rerun is refused
    // with a 400 and leaves no side effects.
    const run = await this.runsService.getById(cell.runId);
    const snapshot = this.parseSnapshot(cell.runId, run.testCaseSnapshot);
    await assertRunWithinCeiling(
      this.costGuard,
      snapshot,
      [{ provider: cell.provider, modelId: cell.modelId }],
      snapshot.judge ?? (await judgeFor(snapshot, this.settings)),
    );

    // EVALSVC-BUG-006: only a cell already in a TERMINAL status can be
    // re-run. Without this guard, rerunning a cell that is still
    // PENDING/RUNNING resets it to PENDING (attempt+1) while the OLD
    // attempt's worker is still mid-flight; markCellTerminal's
    // IN(PENDING,RUNNING) gate then lets that stale invocation write its
    // result onto the NEW attempt, and the freshly-enqueued rerun job no-ops
    // at process()'s terminal-status guard — the requested rerun never
    // actually executes. Guard the UPDATE itself on the terminal-status set
    // (not just this pre-check) so a concurrent transition between the
    // findOne above and the write below can't slip through.
    //
    // runcellsserv-1-1: also reset tokensIn/tokensOut/latencyMs/costUsd to the
    // fresh-cell baseline (0/0/0/NULL — matching createForTestCase's cell init
    // and the entity @Column defaults). The worker's ERROR path
    // (markCellTerminal) never rewrites these, so without the reset an errored
    // rerun of a previously-PASSED cell kept the prior attempt's costUsd, which
    // finalize()/the boot reconciler then SUM into totalCostUsd over the now-
    // ERRORED cell — inflating the run total by the discarded attempt's cost.
    //
    // The run is reset in the same transaction (eval-svc-006-01): back to
    // RUNNING with its cumulative counters at 0. finalize() will rebuild the
    // counters from run_cells aggregation, so any incremental worker deltas
    // accumulated before finalize are overwritten atomically. Without this reset,
    // the worker's +1 increments on finalize double-count cells that already
    // contributed counters in a prior completion of this run (the counter-drift
    // bug).
    const attempt = cell.attempt + 1;
    const reset = await this.cells.manager.transaction(async (em) => {
      const rows = returningRows<{ id: string }>(
        // returningRows: TypeORM's query() returns `[rows, affectedCount]` for an
        // UPDATE … RETURNING (bare rows only for a SELECT), so reading it as a
        // bare array made `.length` always 2 and defeated the terminal-status
        // guard below against a REAL DB (bare-array unit mocks hid it). Normalize.
        await em.query(
          `UPDATE run_cells SET
        status = $1,
        attempt = $2,
        "capturedOutput" = NULL,
        "capturedJson" = NULL,
        "judgeVerdict" = NULL,
        "diffSummary" = NULL,
        "errorCode" = NULL,
        "errorMessage" = NULL,
        "completedAt" = NULL,
        "tokensIn" = 0,
        "tokensOut" = 0,
        "latencyMs" = 0,
        "costUsd" = NULL
      WHERE id = $3
        AND status IN (
          $4::eval_run_cell_status_enum,
          $5::eval_run_cell_status_enum,
          $6::eval_run_cell_status_enum
        )
      RETURNING id`,
          [
            EvalRunCellStatusENUM.PENDING,
            attempt,
            cellId,
            EvalRunCellStatusENUM.PASSED,
            EvalRunCellStatusENUM.FAILED,
            EvalRunCellStatusENUM.ERRORED,
          ],
        ),
      );
      if (rows.length === 0) return false;
      await this.runsService.resetForRerun(cell.runId, em);
      return true;
    });
    if (reset) {
      // H1 rerun-dedup fix: the new attempt that was just written to the DB makes
      // a new jobId, so BullMQ does not silently no-op the add() while it still
      // keeps the job of the prior attempt.
      await this.enqueueCommitted(
        { cellId, runId: cell.runId, attempt },
        cell.provider,
      );
    } else if (
      // A PENDING cell without a job is not waiting for anything, so the rerun is
      // what it needs. One with a job is refused.
      cell.status !== EvalRunCellStatusENUM.PENDING ||
      !(await this.requeuePending(cell))
    ) {
      throw new ConflictException(
        `cell ${cellId} is not in a terminal status (current: ${cell.status}); cannot rerun a cell that is still pending/running`,
      );
    }

    // eval-svc-04-F4: re-read with the same L2 runId scope as the existence
    // check above. Benign today (cellId is the PK) but keeps the scoping
    // invariant the surrounding code documents as load-bearing consistent.
    const updated = await this.cells.findOne({
      where: { id: cellId, runId: cell.runId },
    });
    // runcellsserv-1-6: defensive null check. The row was just updated above, but
    // a concurrent hard-delete between the write and this re-read would null
    // `updated`; return a clean 404 instead of a raw TypeError from `updated!`.
    if (!updated) {
      throw new NotFoundException(`run cell ${cellId} not found after rerun`);
    }
    return this.toDTO(updated);
  }

  async addCellAndRun(
    runId: string,
    provider: EvalProviderENUM,
    modelId: string,
  ): Promise<RunCellDTO> {
    // Throws NotFoundException via runsService if the run doesn't exist.
    const run = await this.runsService.getById(runId);

    // Validate model membership against the frozen `run.testCaseSnapshot`
    // OR the live `test_cases.models` (e.g. when a user edits a test case to
    // add a model and then clicks Run on its "Not yet tested" row in an
    // existing run). Cost guard and worker execution continue to use the frozen
    // `snapshot` prompts/expected values.
    const snapshot = this.parseSnapshot(runId, run.testCaseSnapshot);

    const inSnapshot = snapshot.models.some(
      (m) => m.provider === provider && m.modelId === modelId,
    );
    let inLiveTestCase = false;
    if (!inSnapshot && this.testCases) {
      const liveTestCase = await this.testCases.findOne({
        where: { id: run.testCaseId },
      });
      inLiveTestCase =
        Array.isArray(liveTestCase?.models) &&
        liveTestCase.models.some(
          (m) => m.provider === provider && m.modelId === modelId,
        );
    }
    if (!inSnapshot && !inLiveTestCase) {
      throw new BadRequestException(
        `model ${provider}/${modelId} is not in run ${runId}'s snapshot models or current test case models`,
      );
    }

    // Pre-flight cost ceiling for the single model being added, estimated
    // against the snapshot's prompts. Throws DryRunCostGuardError (mapped to
    // 400) before any row is written.
    await assertRunWithinCeiling(
      this.costGuard,
      snapshot,
      [{ provider, modelId }],
      snapshot.judge ?? (await judgeFor(snapshot, this.settings)),
    );

    const existing = await this.cells.findOne({
      where: { runId, provider, modelId },
    });
    if (existing) {
      throw new ConflictException(
        `cell already exists for run ${runId} / ${provider} / ${modelId}`,
      );
    }

    const cellId = uuidv7();
    const now = new Date();
    const entity = this.cells.create({
      id: cellId,
      runId,
      provider,
      modelId,
      status: EvalRunCellStatusENUM.PENDING,
      capturedOutput: null,
      capturedJson: null,
      judgeVerdict: null,
      diffSummary: null,
      tokensIn: 0,
      tokensOut: 0,
      latencyMs: 0,
      costUsd: null,
      errorCode: null,
      errorMessage: null,
      attempt: 0,
      createdAt: now,
      completedAt: null,
    });

    // Steps 1–3 execute atomically. If two concurrent requests both pass the
    // app-level findOne pre-check, the unique index on (runId, provider, modelId)
    // ensures only one INSERT succeeds; the loser gets a 23505 error caught below.
    try {
      await this.cells.manager.transaction(async (em) => {
        await em.save(RunCellEntity, entity);
        // Atomic increment — avoids read-modify-write race on totalCells.
        await em.query(
          `UPDATE runs SET "totalCells" = "totalCells" + $1 WHERE id = $2`,
          [1, runId],
        );
        // Flip run status to RUNNING and zero cumulative counters so finalize()
        // rebuilds them from run_cells aggregation when the new cell terminates.
        await em.update(RunEntity, runId, {
          status: EvalRunStatusENUM.RUNNING,
          completedCells: 0,
          passedCells: 0,
          failedCells: 0,
          erroredCells: 0,
          completedAt: null,
        });
      });
    } catch (err) {
      if (
        err instanceof QueryFailedError &&
        (err as QueryFailedError & { driverError?: { code?: string } })
          .driverError?.code === '23505'
      ) {
        throw new ConflictException(
          `cell already exists for run ${runId} / ${provider} / ${modelId}`,
        );
      }
      throw err;
    }

    // Enqueue AFTER the transaction commits so the worker never sees a missing
    // cell row. New cells start at attempt=0.
    await this.enqueueCommitted({ cellId, runId, attempt: 0 }, provider);

    const saved = await this.cells.findOne({ where: { id: cellId } });
    // runcellsserv-1-6: defensive null check (see rerun()). A concurrent delete
    // between the commit and this re-read would null `saved` → clean 404 rather
    // than a raw TypeError from `saved!`.
    if (!saved) {
      throw new NotFoundException(
        `run cell ${cellId} not found after creation`,
      );
    }
    return this.toDTO(saved);
  }

  /**
   * Queue a cell whose PENDING row is committed. The row is what counts: if the
   * queue fails, LostCellRecovery queues the cell from it, so the caller is not
   * told of a failure that a retry could not mend (eval-svc-006-01).
   *
   * EVALSVC-BUG-001 / H1 finalize-leg fix: the run is RUNNING again, but
   * `finalize-${runId}` is deterministic and retained for 1h by
   * removeOnComplete. If the run had already finalized recently, the retained
   * completed job would silently dedup the cell's enqueueRunFinalize call, so it
   * goes first.
   */
  private async enqueueCommitted(
    payload: CellJobPayload,
    provider: EvalProviderENUM,
  ): Promise<void> {
    try {
      await withinQueueWait(
        this.queueService
          .removeFinalizeJob(payload.runId)
          .then(() => this.queueService.enqueueCell(payload, provider)),
      );
    } catch (err) {
      this.leaveToSweep(payload, err);
    }
  }

  /** Whether the cell runs now or soon because of this call: false if its job is live. */
  private async requeuePending(cell: RunCellEntity): Promise<boolean> {
    const payload = {
      cellId: cell.id,
      runId: cell.runId,
      attempt: cell.attempt,
    };
    try {
      return await withinQueueWait(
        this.queueService.requeueCell(payload, cell.provider),
      );
    } catch (err) {
      this.leaveToSweep(payload, err);
      return true;
    }
  }

  private leaveToSweep(payload: CellJobPayload, err: unknown): void {
    this.log.error(
      `cell ${payload.cellId} of run ${payload.runId} is not queued yet, the periodic sweep will do it: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  toDTO(cell: RunCellEntity): RunCellDTO {
    const dto = new RunCellDTO();
    dto.id = cell.id;
    dto.runId = cell.runId;
    dto.provider = cell.provider;
    dto.modelId = cell.modelId;
    dto.status = cell.status;
    dto.capturedOutput = cell.capturedOutput;
    dto.capturedJson = cell.capturedJson;
    dto.judgeVerdict = cell.judgeVerdict;
    dto.diffSummary = cell.diffSummary;
    dto.tokensIn = cell.tokensIn;
    dto.tokensOut = cell.tokensOut;
    dto.latencyMs = cell.latencyMs;
    dto.costUsd = cell.costUsd !== null ? Number(cell.costUsd) : null;
    dto.errorCode = cell.errorCode;
    dto.errorMessage = cell.errorMessage;
    dto.attempt = cell.attempt;
    dto.createdAt = cell.createdAt.toISOString();
    dto.completedAt = cell.completedAt ? cell.completedAt.toISOString() : null;
    return dto;
  }
}
