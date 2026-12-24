import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import * as http from 'node:http';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { AppModule } from '../src/app.module.js';
import { evalDataSource } from '../src/data-source.js';
import { EvalCellQueueService } from '../src/workers/eval-cell-queue.service.js';
import { resetTestDb } from './bootstrap-test-app.js';
import { isEvalTestDbName } from './e2e-setup.js';
import { INTERNAL_AUTH_HEADER } from './authHeader.js';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';
import { EvalRunStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-status.enum';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-cell-status.enum';

// Guard against running against the wrong DB. evalDataSource resolves DB_NAME
// at import time, so process.env assignments inside beforeAll are too late.
if (!isEvalTestDbName(process.env.DB_NAME)) {
  throw new Error(
    `[dry-run.e2e-spec] DB_NAME must be 'kineticflux_eval_test' (optionally '_w<N>' suffixed per Jest worker) (got '${process.env.DB_NAME ?? '<unset>'}'). Run via 'npm run test:e2e'.`,
  );
}

// The /test-cases/:id/dry-run endpoint was removed in the EvalTypeENUM reshape
// (commit e422cfe). Synchronous cost-ceiling enforcement now lives on the
// `POST /runs/:id/cells` path: addCellAndRun() calls assertRunWithinCeiling()
// (DryRunCostGuard), which throws a 400 before any cell row is written when the
// per-model estimate exceeds EVAL_HARD_CEILING_MAX_USD. This suite exercises
// that HTTP mapping end-to-end with direct-INSERT seeding (no worker race).

async function insertTestCase(
  ds: DataSource,
  id: string,
  inputData: string,
  models: Array<{ provider: string; modelId: string }>,
): Promise<void> {
  await ds.query(
    `INSERT INTO test_cases (
       id, name, "systemPrompt", "userPrompt", "inputData",
       "evalType", "expectedJson", models, "createdAt", "updatedAt"
     ) VALUES (
       $1, $2, 'sys', 'user', $3,
       'JSON_EXACT', '{}'::jsonb, $4::jsonb, now(), now()
     )`,
    [id, `tc-${id}`, inputData, JSON.stringify(models)],
  );
}

async function insertRun(
  ds: DataSource,
  id: string,
  testCaseId: string,
  // runcellsserv-1-3: addCellAndRun validates membership against the FROZEN
  // run.testCaseSnapshot, so seed a real snapshot mirroring the test case's
  // models (not '{}'). Prompts are short — the ceiling tests rely on the
  // worst-case output-token budget, not prompt length.
  snapshotModels: Array<{ provider: string; modelId: string }>,
): Promise<void> {
  const snapshot = {
    systemPrompt: 'sys',
    userPrompt: 'user',
    inputData: '{}',
    models: snapshotModels,
  };
  await ds.query(
    `INSERT INTO runs (
       id, "testCaseId", "testCaseSnapshot", kind, status,
       "totalCells", "completedCells", "passedCells", "failedCells", "erroredCells",
       "totalCostUsd", "completedAt", "createdAt"
     ) VALUES (
       $1, $2, $4::jsonb, 'MANUAL', $3,
       0, 0, 0, 0, 0,
       0, NULL, now()
     )`,
    [id, testCaseId, EvalRunStatusENUM.COMPLETED, JSON.stringify(snapshot)],
  );
}

describe('cost-ceiling enforcement on POST /runs/:id/cells (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;

  beforeAll(async () => {
    // Tiny ceiling so any real prompt with a known per-token rate trips the
    // guard. Read at module-compile time by resolveHardCeilingUsd(), so it must
    // be set BEFORE Test.createTestingModule() compiles the CostCalculatorModule.
    process.env.EVAL_HARD_CEILING_MAX_USD = '0.0000001';

    await resetTestDb();

    // Stub the queue so the OLLAMA happy-path doesn't leave a real BullMQ job
    // in the shared Redis namespace — a dangling job races other e2e suites
    // (the queue's Redis namespace is shared across e2e workers even though
    // each worker now has its own DB). This suite only asserts the synchronous
    // guard/HTTP contract, not worker execution.
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(EvalCellQueueService)
      .useValue({
        enqueueCell: jest.fn().mockResolvedValue(undefined),
        enqueueRunFinalize: jest.fn().mockResolvedValue(undefined),
        // EVALSVC-BUG-001 (run-cells.service.ts) added a removeFinalizeJob()
        // call to addCellAndRun(); this stub predates that fix and was
        // missing the method, so every OLLAMA-cell POST here 500'd with
        // "this.queueService.removeFinalizeJob is not a function".
        removeFinalizeJob: jest.fn().mockResolvedValue(undefined),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();

    ds = app.get(DataSource);
  });

  afterAll(async () => {
    await app.close();
    if (evalDataSource.isInitialized) await evalDataSource.destroy();
  });

  it('400 when the per-model estimate exceeds EVAL_HARD_CEILING_MAX_USD', async () => {
    const testCaseId = uuidv7();
    const runId = uuidv7();
    // claude-opus-5-6 has a known cost rate; with a tiny ceiling and a
    // non-trivial prompt the estimate exceeds it.
    await insertTestCase(ds, testCaseId, 'x'.repeat(5000), [
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' },
    ]);
    await insertRun(ds, runId, testCaseId, [
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' },
    ]);

    const res = await request(app.getHttpServer() as http.Server)
      .post(`/runs/${runId}/cells`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-opus-5-6',
      });

    expect(res.status).toBe(400);

    // The guard rejects BEFORE any cell row is written.
    const cells = await ds.query<Array<{ id: string }>>(
      `SELECT id FROM run_cells WHERE "runId" = $1`,
      [runId],
    );
    expect(cells).toHaveLength(0);
  });

  it('201 for OLLAMA (explicitly free — cost 0, guard passes) even under a tiny ceiling', async () => {
    const testCaseId = uuidv7();
    const runId = uuidv7();
    // OLLAMA is explicitly free: rateFor returns a zero rate -> estimate is 0,
    // the guard passes (NOT fail-closed). Cell is created normally.
    await insertTestCase(ds, testCaseId, 'x'.repeat(5000), [
      { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3:latest' },
    ]);
    await insertRun(ds, runId, testCaseId, [
      { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3:latest' },
    ]);

    const res = await request(app.getHttpServer() as http.Server)
      .post(`/runs/${runId}/cells`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3:latest' });

    expect(res.status).toBe(201);

    const cells = await ds.query<Array<{ id: string }>>(
      `SELECT id FROM run_cells WHERE "runId" = $1`,
      [runId],
    );
    expect(cells).toHaveLength(1);
  });

  it('400 fail-closed for an UNKNOWN non-Ollama model rate (H12)', async () => {
    const testCaseId = uuidv7();
    const runId = uuidv7();
    // A non-free provider model with no rate row -> estimate is null -> the
    // guard fails closed (cannot enforce the ceiling) -> 400, no cell written.
    await insertTestCase(ds, testCaseId, 'x'.repeat(5000), [
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-future-99' },
    ]);
    await insertRun(ds, runId, testCaseId, [
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-future-99' },
    ]);

    const res = await request(app.getHttpServer() as http.Server)
      .post(`/runs/${runId}/cells`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-future-99',
      });

    expect(res.status).toBe(400);

    const cells = await ds.query<Array<{ id: string }>>(
      `SELECT id FROM run_cells WHERE "runId" = $1`,
      [runId],
    );
    expect(cells).toHaveLength(0);
  });

  it('400 — rerun of an existing cell is refused when its estimate exceeds the ceiling (runcellsserv-1-5)', async () => {
    const testCaseId = uuidv7();
    const runId = uuidv7();
    const cellId = uuidv7();
    // claude-opus-5-6 has a known non-zero rate; even short snapshot prompts
    // plus the worst-case output-token budget exceed the tiny ceiling. rerun
    // estimates against the snapshot for the cell's own (provider, modelId).
    await insertTestCase(ds, testCaseId, 'x'.repeat(5000), [
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' },
    ]);
    await insertRun(ds, runId, testCaseId, [
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' },
    ]);
    // Seed a terminal (PASSED) cell that a rerun would target.
    await ds.query(
      `INSERT INTO run_cells (
         id, "runId", provider, "modelId", status,
         "tokensIn", "tokensOut", "latencyMs", attempt, "createdAt"
       ) VALUES ($1, $2, $3, $4, $5, 0, 0, 0, 0, now())`,
      [
        cellId,
        runId,
        EvalProviderENUM.ANTHROPIC,
        'claude-opus-5-6',
        EvalRunCellStatusENUM.PASSED,
      ],
    );

    const res = await request(app.getHttpServer() as http.Server)
      .post(`/runs/${runId}/cells/${cellId}/rerun`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send();

    expect(res.status).toBe(400);

    // Pre-flight: the guard rejects BEFORE mutating the cell — it is still
    // PASSED at attempt 0 (never reset to PENDING/attempt+1).
    const [cellRow] = await ds.query<
      Array<{ status: string; attempt: string }>
    >(`SELECT status, attempt FROM run_cells WHERE id = $1`, [cellId]);
    expect(cellRow.status).toBe(EvalRunCellStatusENUM.PASSED);
    expect(Number(cellRow.attempt)).toBe(0);
  });

  it('400 from class-validator on invalid provider payload', async () => {
    const testCaseId = uuidv7();
    const runId = uuidv7();
    await insertTestCase(ds, testCaseId, 'tiny', [
      { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3:latest' },
    ]);
    await insertRun(ds, runId, testCaseId, [
      { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3:latest' },
    ]);

    await request(app.getHttpServer() as http.Server)
      .post(`/runs/${runId}/cells`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ provider: 'NOT_A_PROVIDER', modelId: 'm' })
      .expect(400);
  });
});
