import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import * as http from 'node:http';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { AppModule } from '../src/app.module.js';
import { evalDataSource } from '../src/data-source.js';
import { EvalCellQueueService } from '../src/workers/eval-cell-queue.service.js';
import { RunsService } from '../src/runs/runs.service.js';
import { resetTestDb } from './bootstrap-test-app.js';
import { isEvalTestDbName } from './e2e-setup.js';
import { INTERNAL_AUTH_HEADER } from './authHeader.js';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { EvalRunStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-status.enum';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-cell-status.enum';

// Guard against running against the wrong DB (import-time — see run-cells-add).
if (!isEvalTestDbName(process.env.DB_NAME)) {
  throw new Error(
    `[run-cells-rerun.e2e-spec] DB_NAME must be 'kineticflux_eval_test' (optionally '_w<N>' suffixed per Jest worker) (got '${process.env.DB_NAME ?? '<unset>'}'). Run via 'npm run test:e2e'.`,
  );
}

// A known, cheap, non-Ollama model so the rerun cost-ceiling pre-flight
// (runcellsserv-1-5) resolves a real rate and passes under a high ceiling —
// while still carrying a non-zero recorded cost we can prove gets discarded.
const MODEL_ID = 'claude-haiku-5-5';

async function insertTestCase(ds: DataSource, id: string): Promise<void> {
  await ds.query(
    `INSERT INTO test_cases (
       id, name, "systemPrompt", "userPrompt", "inputData",
       "evalType", models, "createdAt", "updatedAt"
     ) VALUES (
       $1, $2, 'sys', 'user', '{}',
       'JSON_EXACT', $3::jsonb, now(), now()
     )`,
    [
      id,
      `tc-${id}`,
      JSON.stringify([
        { provider: EvalProviderENUM.ANTHROPIC, modelId: MODEL_ID },
      ]),
    ],
  );
}

async function insertRun(
  ds: DataSource,
  id: string,
  testCaseId: string,
  totalCostUsd: number,
): Promise<void> {
  const snapshot = {
    systemPrompt: 'sys',
    userPrompt: 'user',
    inputData: 'input',
    models: [{ provider: EvalProviderENUM.ANTHROPIC, modelId: MODEL_ID }],
  };
  await ds.query(
    `INSERT INTO runs (
       id, "testCaseId", "testCaseSnapshot", kind, status,
       "totalCells", "completedCells", "passedCells", "failedCells", "erroredCells",
       "totalCostUsd", "completedAt", "createdAt"
     ) VALUES (
       $1, $2, $4::jsonb, 'MANUAL', $3,
       1, 1, 1, 0, 0,
       $5, now(), now()
     )`,
    [
      id,
      testCaseId,
      EvalRunStatusENUM.COMPLETED,
      JSON.stringify(snapshot),
      totalCostUsd,
    ],
  );
}

async function insertCell(
  ds: DataSource,
  opts: {
    id: string;
    runId: string;
    status: EvalRunCellStatusENUM;
    costUsd: number | null;
    tokensIn?: number;
    tokensOut?: number;
    latencyMs?: number;
  },
): Promise<void> {
  await ds.query(
    `INSERT INTO run_cells (
       id, "runId", provider, "modelId", status,
       "tokensIn", "tokensOut", "latencyMs", "costUsd", attempt, "createdAt"
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9, 0, now()
     )`,
    [
      opts.id,
      opts.runId,
      EvalProviderENUM.ANTHROPIC,
      MODEL_ID,
      opts.status,
      opts.tokensIn ?? 0,
      opts.tokensOut ?? 0,
      opts.latencyMs ?? 0,
      opts.costUsd,
    ],
  );
}

describe('POST /runs/:id/cells/:cellId/rerun (e2e — real Postgres)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let runsService: RunsService;

  beforeAll(async () => {
    // Explicit HIGH ceiling so the rerun cost pre-flight always passes here,
    // regardless of test-file ordering (dry-run.e2e sets a tiny ceiling on the
    // shared process env; resolveHardCeilingUsd reads it at module-compile time).
    process.env.EVAL_HARD_CEILING_MAX_USD = '1000';

    await resetTestDb();

    // Stub the queue so rerun's enqueueCell/removeFinalizeJob don't leave a real
    // BullMQ job in the shared Redis namespace (cross-suite contamination — see
    // run-cells-add.e2e). This suite asserts the synchronous DB contract of
    // rerun + finalize, not worker execution.
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(EvalCellQueueService)
      .useValue({
        enqueueCell: jest.fn().mockResolvedValue(undefined),
        enqueueRunFinalize: jest.fn().mockResolvedValue(undefined),
        removeFinalizeJob: jest.fn().mockResolvedValue(undefined),
        // As if the job of a PENDING cell still waits.
        requeueCell: jest.fn().mockResolvedValue(false),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();

    ds = app.get(DataSource);
    runsService = app.get(RunsService);
  });

  afterAll(async () => {
    await app.close();
    if (evalDataSource.isInitialized) await evalDataSource.destroy();
  });

  // -------------------------------------------------------------------------
  // runcellsserv-1-1: a rerun that ends ERRORED must NOT keep the prior
  // attempt's cost. rerun() resets costUsd/tokens/latency to the fresh-cell
  // baseline; the worker ERROR path never rewrites them; finalize() then SUMs
  // over the ERRORED cell and must therefore see 0, not the discarded cost.
  // -------------------------------------------------------------------------
  it('discards the prior attempt cost when an errored rerun is finalized (totalCostUsd excludes it)', async () => {
    const testCaseId = uuidv7();
    const runId = uuidv7();
    const cellId = uuidv7();

    await insertTestCase(ds, testCaseId);
    // Run finalized once with a real cost of $0.05 on the single passed cell.
    await insertRun(ds, runId, testCaseId, 0.05);
    await insertCell(ds, {
      id: cellId,
      runId,
      status: EvalRunCellStatusENUM.PASSED,
      costUsd: 0.05,
      tokensIn: 100,
      tokensOut: 200,
      latencyMs: 1234,
    });

    // 1. Rerun the passed cell.
    const res = await request(app.getHttpServer() as http.Server)
      .post(`/runs/${runId}/cells/${cellId}/rerun`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send();
    expect(res.status).toBe(201);

    // 2. The reset landed: cell is PENDING@attempt=1 with cost/usage zeroed.
    const [cellRow] = await ds.query<
      Array<{
        status: string;
        attempt: string;
        costUsd: string | null;
        tokensIn: string;
        tokensOut: string;
        latencyMs: string;
      }>
    >(
      `SELECT status, attempt, "costUsd", "tokensIn", "tokensOut", "latencyMs"
       FROM run_cells WHERE id = $1`,
      [cellId],
    );
    expect(cellRow.status).toBe(EvalRunCellStatusENUM.PENDING);
    expect(Number(cellRow.attempt)).toBe(1);
    expect(cellRow.costUsd).toBeNull();
    expect(Number(cellRow.tokensIn)).toBe(0);
    expect(Number(cellRow.tokensOut)).toBe(0);
    expect(Number(cellRow.latencyMs)).toBe(0);

    // 3. Simulate the worker's ERROR terminal write (markCellTerminal error
    //    path) — it sets status/errorCode/completedAt and pointedly does NOT
    //    touch cost/usage.
    await ds.query(
      `UPDATE run_cells SET
         status = $2::eval_run_cell_status_enum,
         "errorCode" = 'PROVIDER_AUTH_FAIL',
         "completedAt" = now()
       WHERE id = $1`,
      [cellId, EvalRunCellStatusENUM.ERRORED],
    );

    // 4. Finalize (the same source of truth as the reconciler).
    await runsService.finalize(runId);

    const [runRow] = await ds.query<
      Array<{ status: string; totalCostUsd: string; erroredCells: string }>
    >(`SELECT status, "totalCostUsd", "erroredCells" FROM runs WHERE id = $1`, [
      runId,
    ]);
    // The discarded $0.05 is gone — the errored cell contributes NULL → 0.
    expect(Number(runRow.totalCostUsd)).toBe(0);
    expect(Number(runRow.erroredCells)).toBe(1);
    expect(runRow.status).toBe(EvalRunStatusENUM.FAILED);
  });

  // -------------------------------------------------------------------------
  // returningRows regression (surfaces only against a REAL DB): the terminal-
  // status guard reads the UPDATE…RETURNING rows. TypeORM returns
  // `[rows, affectedCount]` for that statement, so a bare-array read made
  // `.length` always 2 and let a NON-terminal cell slip past the 409 guard.
  // -------------------------------------------------------------------------
  it('409s a rerun of a still-PENDING cell (terminal-status guard holds against the real RETURNING tuple)', async () => {
    const testCaseId = uuidv7();
    const runId = uuidv7();
    const cellId = uuidv7();

    await insertTestCase(ds, testCaseId);
    await insertRun(ds, runId, testCaseId, 0);
    await insertCell(ds, {
      id: cellId,
      runId,
      status: EvalRunCellStatusENUM.PENDING,
      costUsd: null,
    });

    const res = await request(app.getHttpServer() as http.Server)
      .post(`/runs/${runId}/cells/${cellId}/rerun`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send();
    expect(res.status).toBe(409);

    // Untouched: still PENDING at attempt 0 (the guarded UPDATE matched no row).
    const [cellRow] = await ds.query<
      Array<{ status: string; attempt: string }>
    >(`SELECT status, attempt FROM run_cells WHERE id = $1`, [cellId]);
    expect(cellRow.status).toBe(EvalRunCellStatusENUM.PENDING);
    expect(Number(cellRow.attempt)).toBe(0);
  });
});
