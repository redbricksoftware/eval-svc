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
    `[runs-keyset-pagination.e2e-spec] DB_NAME must be 'kineticflux_eval_test' (optionally '_w<N>' suffixed per Jest worker) (got '${process.env.DB_NAME ?? '<unset>'}'). Run via 'npm run test:e2e' or set the env var explicitly.`,
  );
}

// ---------------------------------------------------------------------------
// DB helpers — direct INSERTs (no BullMQ worker races). We control BOTH the id
// and the createdAt so we can force two runs to share an IDENTICAL millisecond
// timestamp — the exact collision the keyset tiebreaker must survive.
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
// Suite — runsservice-1-2: keyset pagination must not drop a same-millisecond
// sibling at a page boundary. Real Postgres + real uuidv7 ids + real
// timestamptz(ms) — invisible to unit mocks.
// ---------------------------------------------------------------------------

describe('GET /test-cases/:id/runs keyset pagination (same-ms tiebreaker, e2e)', () => {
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

  async function pageAllIds(testCaseId: string): Promise<string[]> {
    const seen: string[] = [];
    let cursor: string | undefined;
    // Bounded loop so a pagination regression (e.g. a non-advancing cursor)
    // can't spin forever — 20 iterations is far beyond our 3-row fixture.
    for (let guard = 0; guard < 20; guard++) {
      const url =
        `/test-cases/${testCaseId}/runs?limit=1` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
      const res = await request(app.getHttpServer() as http.Server)
        .get(url)
        .set('Authorization', INTERNAL_AUTH_HEADER);
      expect(res.status).toBe(200);
      const body = res.body as {
        items: Array<{ id: string }>;
        nextCursor: string | null;
      };
      for (const r of body.items) seen.push(r.id);
      if (!body.nextCursor) break;
      cursor = body.nextCursor;
    }
    return seen;
  }

  it('does not drop a same-millisecond sibling at a page boundary (limit=1)', async () => {
    const tc = uuidv7();
    await insertTestCase(ds, tc);

    // Two runs share an IDENTICAL createdAt millisecond. Their uuidv7 ids are
    // the ONLY total-order tiebreaker; sort lexically (== Postgres uuid byte
    // order) so we know the (createdAt DESC, id DESC) page order up front.
    const [idLo, idHi] = [uuidv7(), uuidv7()].sort();
    const sameMs = new Date('2026-05-22T10:00:00.123Z');

    // A third, strictly-older run to prove pagination continues correctly past
    // the tie.
    const idOld = uuidv7();
    const older = new Date('2026-05-21T10:00:00.000Z');

    await insertRun(ds, {
      id: idHi,
      testCaseId: tc,
      status: EvalRunStatusENUM.COMPLETED,
      createdAt: sameMs,
    });
    await insertRun(ds, {
      id: idLo,
      testCaseId: tc,
      status: EvalRunStatusENUM.COMPLETED,
      createdAt: sameMs,
    });
    await insertRun(ds, {
      id: idOld,
      testCaseId: tc,
      status: EvalRunStatusENUM.FAILED,
      createdAt: older,
    });

    const seen = await pageAllIds(tc);

    // (createdAt DESC, id DESC): the two same-ms rows come first — higher id,
    // then lower id — then the older run. The lower-id sibling (idLo) sits
    // EXACTLY on the page-1→page-2 boundary; a createdAt-only keyset
    // (`createdAt < cursor`) would skip it because its createdAt equals the
    // cursor. The tuple keyset keeps it.
    expect(seen).toEqual([idHi, idLo, idOld]);
    // Every row surfaced exactly once — no skip, no duplicate.
    expect(new Set(seen).size).toBe(3);
  });
});
