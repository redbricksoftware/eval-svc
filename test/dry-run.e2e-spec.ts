import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import * as http from 'node:http';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { AppModule } from '../src/app.module.js';
import { evalDataSource } from '../src/data-source.js';
import { EvalCellQueueService } from '../src/workers/eval-cell-queue.service.js';
import { INTERNAL_AUTH_HEADER } from './authHeader.js';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { EvalRunStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-status.enum';

// Guard against running against the wrong DB. evalDataSource resolves DB_NAME
// at import time, so process.env assignments inside beforeAll are too late.
if (process.env.DB_NAME !== 'kineticflux_eval_test') {
  throw new Error(
    `[dry-run.e2e-spec] DB_NAME must be 'kineticflux_eval_test' (got '${process.env.DB_NAME ?? '<unset>'}'). Run via 'npm run test:e2e'.`,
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
): Promise<void> {
  await ds.query(
    `INSERT INTO runs (
       id, "testCaseId", "testCaseSnapshot", kind, status,
       "totalCells", "completedCells", "passedCells", "failedCells", "erroredCells",
       "totalCostUsd", "completedAt", "createdAt"
     ) VALUES (
       $1, $2, '{}'::jsonb, 'MANUAL', $3,
       0, 0, 0, 0, 0,
       0, NULL, now()
     )`,
    [id, testCaseId, EvalRunStatusENUM.COMPLETED],
  );
}

describe('cost-ceiling enforcement on POST /runs/:id/cells (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DB_NAME = 'kineticflux_eval_test';
    // Tiny ceiling so any real prompt with a known per-token rate trips the
    // guard. Read at module-compile time by resolveHardCeilingUsd(), so it must
    // be set BEFORE Test.createTestingModule() compiles the CostCalculatorModule.
    process.env.EVAL_HARD_CEILING_MAX_USD = '0.0000001';

    if (!evalDataSource.isInitialized) await evalDataSource.initialize();
    // Build the schema via migrations, NOT synchronize(true) (memory:
    // "TypeORM synchronize masks migration ordering").
    await evalDataSource.dropDatabase();
    await evalDataSource.runMigrations();

    // Stub the queue so the OLLAMA happy-path doesn't leave a real BullMQ job
    // in the shared Redis namespace — a dangling job races other e2e suites
    // (maxWorkers:1, but the worker processes asynchronously across suites).
    // This suite only asserts the synchronous guard/HTTP contract, not worker
    // execution.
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
    // claude-opus-4-7 has a known cost rate; with a tiny ceiling and a
    // non-trivial prompt the estimate exceeds it.
    await insertTestCase(ds, testCaseId, 'x'.repeat(5000), [
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-opus-4-7' },
    ]);
    await insertRun(ds, runId, testCaseId);

    const res = await request(app.getHttpServer() as http.Server)
      .post(`/runs/${runId}/cells`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-opus-4-7',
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
    await insertRun(ds, runId, testCaseId);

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
    await insertRun(ds, runId, testCaseId);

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

  it('400 from class-validator on invalid provider payload', async () => {
    const testCaseId = uuidv7();
    const runId = uuidv7();
    await insertTestCase(ds, testCaseId, 'tiny', [
      { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3:latest' },
    ]);
    await insertRun(ds, runId, testCaseId);

    await request(app.getHttpServer() as http.Server)
      .post(`/runs/${runId}/cells`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ provider: 'NOT_A_PROVIDER', modelId: 'm' })
      .expect(400);
  });
});
