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
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalRunStatusENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-sdk/types';

// Guard against running against the wrong DB. evalDataSource resolves DB_NAME
// at import time, so process.env assignments inside beforeAll are too late.
// This check fires when the file is loaded — if it throws, jest fails the suite
// with a clear message instead of silently wiping the dev DB.
if (!isEvalTestDbName(process.env.DB_NAME)) {
  throw new Error(
    `[run-cells-add.e2e-spec] DB_NAME must be 'kineticflux_eval_test' (optionally '_w<N>' suffixed per Jest worker) (got '${process.env.DB_NAME ?? '<unset>'}'). Run via 'npm run test:e2e' or set the env var explicitly.`,
  );
}

// ---------------------------------------------------------------------------
// DB helpers — direct INSERTs to avoid BullMQ worker races
// ---------------------------------------------------------------------------

async function insertTestCase(
  ds: DataSource,
  id: string,
  models: Array<{ provider: string; modelId: string }>,
): Promise<void> {
  await ds.query(
    `INSERT INTO test_cases (
       id, name, "systemPrompt", "userPrompt", "inputData",
       "evalType", models, "createdAt", "updatedAt"
     ) VALUES (
       $1, $2, $3, $4, $5,
       'JSON_EXACT', $6::jsonb, now(), now()
     )`,
    [id, `tc-name-${id}`, 'sys', 'user', '{}', JSON.stringify(models)],
  );
}

async function insertRun(
  ds: DataSource,
  opts: {
    id: string;
    testCaseId: string;
    status: EvalRunStatusENUM;
    totalCells: number;
    completedCells: number;
    completedAt?: Date | null;
    // runcellsserv-1-3: addCellAndRun now validates membership + estimates cost
    // against the FROZEN run.testCaseSnapshot (the same source the worker runs
    // from), so seed a real snapshot with the run's models + prompts — not '{}'.
    snapshotModels: Array<{ provider: string; modelId: string }>;
  },
): Promise<void> {
  const snapshot = {
    systemPrompt: 'sys',
    userPrompt: 'user',
    inputData: '{}',
    models: opts.snapshotModels,
  };
  await ds.query(
    `INSERT INTO runs (
       id, "testCaseId", "testCaseSnapshot", kind, status,
       "totalCells", "completedCells", "passedCells", "failedCells", "erroredCells",
       "totalCostUsd", "completedAt", "createdAt"
     ) VALUES (
       $1, $2, $7::jsonb, 'MANUAL', $3,
       $4, $5, 0, 0, 0,
       0, $6, now()
     )`,
    [
      opts.id,
      opts.testCaseId,
      opts.status,
      opts.totalCells,
      opts.completedCells,
      opts.completedAt ?? null,
      JSON.stringify(snapshot),
    ],
  );
}

async function insertRunCell(
  ds: DataSource,
  opts: {
    id: string;
    runId: string;
    provider: EvalProviderENUM;
    modelId: string;
    status: EvalRunCellStatusENUM;
  },
): Promise<void> {
  await ds.query(
    `INSERT INTO run_cells (
       id, "runId", provider, "modelId", status,
       "tokensIn", "tokensOut", "latencyMs", attempt, "createdAt"
     ) VALUES (
       $1, $2, $3, $4, $5,
       0, 0, 0, 0, now()
     )`,
    [opts.id, opts.runId, opts.provider, opts.modelId, opts.status],
  );
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('POST /runs/:id/cells (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;

  beforeAll(async () => {
    await resetTestDb();

    // EVALSVC-TEST-008: stub the queue exactly like dry-run.e2e — the 201
    // happy-path test below adds an OLLAMA cell via addCellAndRun(), which
    // enqueues a real job into the `eval-cell-ollama` queue through the real
    // EvalCellQueueService. With no processor draining it (EVAL_DISABLE_WORKERS
    // only strips WORKER_PROCESSORS, not the queue registrations themselves)
    // the job persists in the shared dev Redis namespace, where a locally
    // running eval-svc dev instance sharing that Redis can pick it up later
    // and execute it against a DB whose rows this suite's next run drops —
    // the exact cross-suite/cross-process contamination test/e2e-setup.ts
    // warns about. This suite only asserts the synchronous HTTP/DB contract,
    // not worker execution, so a no-op stub is correct here.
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
  });

  afterAll(async () => {
    await app.close();
    if (evalDataSource.isInitialized) await evalDataSource.destroy();
  });

  // -------------------------------------------------------------------------
  // Case 1: Happy path
  // -------------------------------------------------------------------------
  it('201 — creates OLLAMA cell, flips run to RUNNING, increments totalCells, zeroes completedCells', async () => {
    const testCaseId = uuidv7();
    const runId = uuidv7();
    const anthropicCellId = uuidv7();

    // seed: test case with Anthropic + Ollama models
    await insertTestCase(ds, testCaseId, [
      {
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-3-5-haiku-latest',
      },
      { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
    ]);

    // seed: run in COMPLETED state with totalCells=1, completedCells=1
    await insertRun(ds, {
      id: runId,
      testCaseId,
      status: EvalRunStatusENUM.COMPLETED,
      totalCells: 1,
      completedCells: 1,
      completedAt: new Date(),
      snapshotModels: [
        {
          provider: EvalProviderENUM.ANTHROPIC,
          modelId: 'claude-3-5-haiku-latest',
        },
        { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
      ],
    });

    // seed: existing Anthropic cell (PASSED)
    await insertRunCell(ds, {
      id: anthropicCellId,
      runId,
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-3-5-haiku-latest',
      status: EvalRunCellStatusENUM.PASSED,
    });

    // POST: add the Ollama cell
    const res = await request(app.getHttpServer() as http.Server)
      .post(`/runs/${runId}/cells`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' });

    expect(res.status).toBe(201);

    const body = res.body as {
      provider: string;
      modelId: string;
      status: string;
      attempt: number;
    };
    expect(body.provider).toBe(EvalProviderENUM.OLLAMA);
    expect(body.modelId).toBe('qwen3.6:latest');
    expect(body.status).toBe(EvalRunCellStatusENUM.PENDING);
    expect(body.attempt).toBe(0);

    // Verify run row: RUNNING, totalCells=2, completedCells=0, completedAt NULL
    const [runRow] = await ds.query<
      Array<{
        status: string;
        totalCells: string;
        completedCells: string;
        completedAt: Date | null;
      }>
    >(
      `SELECT status, "totalCells", "completedCells", "completedAt" FROM runs WHERE id = $1`,
      [runId],
    );

    expect(runRow.status).toBe(EvalRunStatusENUM.RUNNING);
    expect(Number(runRow.totalCells)).toBe(2);
    expect(Number(runRow.completedCells)).toBe(0);
    expect(runRow.completedAt).toBeNull();

    // Verify two cells exist for this run, ordered by provider ASC
    const cells = await ds.query<Array<{ provider: string }>>(
      `SELECT provider FROM run_cells WHERE "runId" = $1 ORDER BY provider`,
      [runId],
    );
    expect(cells).toHaveLength(2);
    expect(cells[0].provider).toBe(EvalProviderENUM.ANTHROPIC); // A < O
    expect(cells[1].provider).toBe(EvalProviderENUM.OLLAMA);
  });

  // -------------------------------------------------------------------------
  // Case 1b: 201 — model added to live test_cases.models after run snapshot
  // -------------------------------------------------------------------------
  it('201 — allows adding a model present in live test_cases.models after the run snapshot was frozen', async () => {
    const testCaseId = uuidv7();
    const runId = uuidv7();

    // Live test case has BOTH Anthropic and Ollama (Ollama added after the run)
    await insertTestCase(ds, testCaseId, [
      {
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-3-5-haiku-latest',
      },
      { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
    ]);

    // Frozen snapshot ONLY had Anthropic when the run was created
    await insertRun(ds, {
      id: runId,
      testCaseId,
      status: EvalRunStatusENUM.COMPLETED,
      totalCells: 1,
      completedCells: 1,
      completedAt: new Date(),
      snapshotModels: [
        {
          provider: EvalProviderENUM.ANTHROPIC,
          modelId: 'claude-3-5-haiku-latest',
        },
      ],
    });

    await insertRunCell(ds, {
      id: uuidv7(),
      runId,
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-3-5-haiku-latest',
      status: EvalRunCellStatusENUM.PASSED,
    });

    const res = await request(app.getHttpServer() as http.Server)
      .post(`/runs/${runId}/cells`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' });

    expect(res.status).toBe(201);
    const body = res.body as {
      provider: string;
      modelId: string;
      status: string;
    };
    expect(body.provider).toBe(EvalProviderENUM.OLLAMA);
    expect(body.modelId).toBe('qwen3.6:latest');
    expect(body.status).toBe(EvalRunCellStatusENUM.PENDING);

    const [runRow] = await ds.query<
      Array<{ status: string; totalCells: string }>
    >(`SELECT status, "totalCells" FROM runs WHERE id = $1`, [runId]);
    expect(runRow.status).toBe(EvalRunStatusENUM.RUNNING);
    expect(Number(runRow.totalCells)).toBe(2);
  });

  // -------------------------------------------------------------------------
  // Case 2: 409 Conflict — cell already exists
  // -------------------------------------------------------------------------
  it('409 — returns Conflict when cell for that provider/model already exists on the run', async () => {
    const testCaseId = uuidv7();
    const runId = uuidv7();

    await insertTestCase(ds, testCaseId, [
      {
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-3-5-haiku-latest',
      },
      { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
    ]);

    await insertRun(ds, {
      id: runId,
      testCaseId,
      status: EvalRunStatusENUM.COMPLETED,
      totalCells: 2,
      completedCells: 2,
      completedAt: new Date(),
      snapshotModels: [
        {
          provider: EvalProviderENUM.ANTHROPIC,
          modelId: 'claude-3-5-haiku-latest',
        },
        { provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' },
      ],
    });

    // seed: both cells already present
    await insertRunCell(ds, {
      id: uuidv7(),
      runId,
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: 'claude-3-5-haiku-latest',
      status: EvalRunCellStatusENUM.PASSED,
    });
    await insertRunCell(ds, {
      id: uuidv7(),
      runId,
      provider: EvalProviderENUM.OLLAMA,
      modelId: 'qwen3.6:latest',
      status: EvalRunCellStatusENUM.PASSED,
    });

    // POST: try to add the Ollama cell again → 409
    const res = await request(app.getHttpServer() as http.Server)
      .post(`/runs/${runId}/cells`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' });

    expect(res.status).toBe(409);
  });

  // -------------------------------------------------------------------------
  // Case 3: 400 BadRequest — model not in test case models list
  // -------------------------------------------------------------------------
  it('400 — returns BadRequest when model is not in the test case models config', async () => {
    const testCaseId = uuidv7();
    const runId = uuidv7();

    // test case has ONLY Anthropic — no Ollama
    await insertTestCase(ds, testCaseId, [
      {
        provider: EvalProviderENUM.ANTHROPIC,
        modelId: 'claude-3-5-haiku-latest',
      },
    ]);

    await insertRun(ds, {
      id: runId,
      testCaseId,
      status: EvalRunStatusENUM.COMPLETED,
      totalCells: 1,
      completedCells: 1,
      completedAt: new Date(),
      // snapshot carries ONLY Anthropic — matching the test case
      snapshotModels: [
        {
          provider: EvalProviderENUM.ANTHROPIC,
          modelId: 'claude-3-5-haiku-latest',
        },
      ],
    });

    // POST: add an Ollama cell → 400 (not in the snapshot models config)
    const res = await request(app.getHttpServer() as http.Server)
      .post(`/runs/${runId}/cells`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' });

    expect(res.status).toBe(400);
  });

  // -------------------------------------------------------------------------
  // Case 4: 404 NotFound — run does not exist
  // -------------------------------------------------------------------------
  it('404 — returns NotFound when the run id does not exist', async () => {
    const nonExistentRunId = uuidv7();

    const res = await request(app.getHttpServer() as http.Server)
      .post(`/runs/${nonExistentRunId}/cells`)
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ provider: EvalProviderENUM.OLLAMA, modelId: 'qwen3.6:latest' });

    expect(res.status).toBe(404);
  });
});
