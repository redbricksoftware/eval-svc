import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import * as http from 'node:http';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { AppModule } from '../src/app.module.js';
import { evalDataSource } from '../src/data-source.js';
import { resetTestDb } from './bootstrap-test-app.js';
import { isEvalTestDbName } from './e2e-setup.js';
import { INTERNAL_AUTH_HEADER } from './authHeader.js';
import { EvalRunStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-status.enum';

// Guard against running against the wrong DB. evalDataSource resolves DB_NAME
// at import time, so process.env assignments inside beforeAll are too late.
if (!isEvalTestDbName(process.env.DB_NAME)) {
  throw new Error(
    `[runs-latest-batch.e2e-spec] DB_NAME must be 'kineticflux_eval_test' (optionally '_w<N>' suffixed per Jest worker) (got '${process.env.DB_NAME ?? '<unset>'}'). Run via 'npm run test:e2e' or set the env var explicitly.`,
  );
}

// ---------------------------------------------------------------------------
// DB helpers — direct INSERTs (no BullMQ worker races)
// ---------------------------------------------------------------------------

async function insertTestCase(ds: DataSource, id: string): Promise<void> {
  await ds.query(
    `INSERT INTO test_cases (
       id, name, "systemPrompt", "userPrompt", "inputData",
       "evalType", models, "createdAt", "updatedAt"
     ) VALUES (
       $1, $2, 'sys', 'user', '{}',
       'JSON_EXACT', '[]'::jsonb, now(), now()
     )`,
    [id, `tc-name-${id}`],
  );
}

async function insertRun(
  ds: DataSource,
  opts: {
    id: string;
    testCaseId: string;
    status: EvalRunStatusENUM;
    createdAt: Date;
  },
): Promise<void> {
  await ds.query(
    `INSERT INTO runs (
       id, "testCaseId", "testCaseSnapshot", kind, status,
       "totalCells", "completedCells", "passedCells", "failedCells", "erroredCells",
       "totalCostUsd", "completedAt", "createdAt"
     ) VALUES (
       $1, $2, '{}'::jsonb, 'MANUAL', $3,
       0, 0, 0, 0, 0,
       0, NULL, $4
     )`,
    [opts.id, opts.testCaseId, opts.status, opts.createdAt],
  );
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('GET /runs/latest (batch latest-run-per-test-case, e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;

  beforeAll(async () => {
    await resetTestDb();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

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

  it('returns the LATEST run per test case in a single response', async () => {
    const tcA = uuidv7();
    const tcB = uuidv7();
    const tcNoRuns = uuidv7();

    await insertTestCase(ds, tcA);
    await insertTestCase(ds, tcB);
    await insertTestCase(ds, tcNoRuns);

    // tcA: an older PENDING run + a newer COMPLETED run → expect the COMPLETED one.
    const oldRunA = uuidv7();
    const newRunA = uuidv7();
    await insertRun(ds, {
      id: oldRunA,
      testCaseId: tcA,
      status: EvalRunStatusENUM.PENDING,
      createdAt: new Date('2026-05-20T10:00:00Z'),
    });
    await insertRun(ds, {
      id: newRunA,
      testCaseId: tcA,
      status: EvalRunStatusENUM.COMPLETED,
      createdAt: new Date('2026-05-22T10:00:00Z'),
    });

    // tcB: a single FAILED run.
    const runB = uuidv7();
    await insertRun(ds, {
      id: runB,
      testCaseId: tcB,
      status: EvalRunStatusENUM.FAILED,
      createdAt: new Date('2026-05-21T10:00:00Z'),
    });

    const res = await request(app.getHttpServer() as http.Server)
      .get(`/runs/latest?testCaseIds=${tcA},${tcB},${tcNoRuns}`)
      .set('Authorization', INTERNAL_AUTH_HEADER);

    expect(res.status).toBe(200);
    const body = res.body as Array<{
      id: string;
      testCaseId: string;
      status: string;
    }>;

    // One row per test case THAT HAS a run; tcNoRuns is absent.
    expect(body).toHaveLength(2);

    const byTc = new Map(body.map((r) => [r.testCaseId, r]));
    expect(byTc.get(tcA)?.id).toBe(newRunA); // newest wins
    expect(byTc.get(tcA)?.status).toBe(EvalRunStatusENUM.COMPLETED);
    expect(byTc.get(tcB)?.id).toBe(runB);
    expect(byTc.has(tcNoRuns)).toBe(false);
  });

  it('returns [] for an empty testCaseIds param', async () => {
    const res = await request(app.getHttpServer() as http.Server)
      .get(`/runs/latest?testCaseIds=`)
      .set('Authorization', INTERNAL_AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it('does NOT collide with GET /runs/:id (latest is a static segment)', async () => {
    // A bare /runs/latest with no ids resolves to the batch route (→ []),
    // NOT the :id route (which would 400 on the non-UUID "latest").
    const res = await request(app.getHttpServer() as http.Server)
      .get(`/runs/latest`)
      .set('Authorization', INTERNAL_AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });
});
