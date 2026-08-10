import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import * as http from 'node:http';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { EvalProviderENUM } from '@kineticflux/shared-dto/enums/eval-provider.enum';
import { EvalRunStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-status.enum';
import { EvalRunCellStatusENUM } from '@kineticflux/shared-dto/enums/eval-run-cell-status.enum';
import { INTERNAL_AUTH_HEADER } from './authHeader.js';
import { isEvalTestDbName } from './e2e-setup.js';

/**
 * EVALSVC-TEST-004 / EVALSVC-TEST-007 — the core raw-SQL state-machine writes
 * (RunsService.finalize(), the worker's counter-increment UPDATEs, the
 * reconciler's failTerminalRuns()) and the real BullMQ enqueue -> process ->
 * finalize -> SSE pipeline never ran against a real Postgres/Redis in any
 * test: every other e2e suite sets EVAL_DISABLE_WORKERS=true (test/e2e-setup.ts)
 * so the @Processor classes never register, and the unit specs assert only
 * mocked repo calls or SQL-text substrings.
 *
 * This suite OPTS IN: it sets EVAL_DISABLE_WORKERS=false and dynamically
 * imports AppModule/data-source AFTER that assignment, so the module-level
 * `WORKERS_DISABLED` const in workers.module.ts (evaluated once at import
 * time) picks up the override — a static top-of-file `import` would resolve
 * before this file's own body runs (ESM import hoisting) and miss it. A
 * MockLLMDriver is swapped into the app's real DriverRegistry singleton after
 * boot so the real worker pipeline never makes an outbound provider call.
 *
 * Uses the real dev Redis (localhost:6379), but NOT the shared BULL_PREFIX=eval-svc
 * default: test/e2e-setup.ts suffixes BULL_PREFIX per Jest worker
 * (`eval-svc-test-w<N>`), same as its DB_NAME/DB_READ_NAME suffixing, so this
 * suite's real BullMQ queues never collide with a running dev eval-svc worker
 * (or a sibling Jest worker) sharing that Redis instance — alongside the real
 * Postgres test DB.
 */

process.env.EVAL_DISABLE_WORKERS = 'false';

if (!isEvalTestDbName(process.env.DB_NAME)) {
  throw new Error(
    `[worker-pipeline.e2e-spec] DB_NAME must be 'kineticflux_eval_test' (optionally '_w<N>' suffixed per Jest worker) (got '${process.env.DB_NAME ?? '<unset>'}'). Run via 'npm run test:e2e' or set the env var explicitly.`,
  );
}

async function insertTestCase(
  ds: DataSource,
  id: string,
  models: Array<{ provider: string; modelId: string }>,
): Promise<void> {
  await ds.query(
    `INSERT INTO test_cases (
       id, name, "systemPrompt", "userPrompt", "inputData",
       "evalType", "expectedJson", models, "createdAt", "updatedAt"
     ) VALUES (
       $1, $2, 'sys', 'user', '{}',
       'JSON_EXACT', '{"ok":true}'::jsonb, $3::jsonb, now(), now()
     )`,
    [id, `tc-pipeline-${id}`, JSON.stringify(models)],
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntilTerminal(
  app: INestApplication,
  runId: string,
  timeoutMs = 15_000,
): Promise<{
  status: string;
  totalCells: number;
  completedCells: number;
  passedCells: number;
  failedCells: number;
  erroredCells: number;
}> {
  const TERMINAL = new Set(['COMPLETED', 'FAILED', 'ABORTED']);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await request(app.getHttpServer() as http.Server)
      .get(`/runs/${runId}`)
      .set('Authorization', INTERNAL_AUTH_HEADER);
    const body = res.body as { status: string };
    if (TERMINAL.has(body.status)) {
      return body as never;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `run ${runId} did not reach a terminal status within ${timeoutMs}ms (last status: ${body.status})`,
      );
    }
    await sleep(150);
  }
}

describe('worker pipeline (e2e, real BullMQ + real Redis + real Postgres)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let mockDriver: import('../src/llmMcpClient/drivers/mock.driver.js').MockLLMDriver;

  beforeAll(async () => {
    const { AppModule } = await import('../src/app.module.js');
    const { evalDataSource } = await import('../src/data-source.js');
    const { DriverRegistry } =
      await import('../src/llmMcpClient/drivers/index.js');
    const { MockLLMDriver } =
      await import('../src/llmMcpClient/drivers/mock.driver.js');

    if (!evalDataSource.isInitialized) await evalDataSource.initialize();
    await evalDataSource.dropDatabase();
    await evalDataSource.runMigrations();

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    // H1: real worker teardown on close() depends on shutdown hooks being on,
    // matching production bootstrap().
    app.enableShutdownHooks();
    await app.init();

    ds = app.get(DataSource);

    // Swap a mock driver into the app's REAL DriverRegistry singleton so the
    // real @Processor workers this test boots never make an outbound call.
    const registry = app.get(DriverRegistry);
    mockDriver = new MockLLMDriver(EvalProviderENUM.ANTHROPIC);
    registry.register(EvalProviderENUM.ANTHROPIC, mockDriver);
  }, 30_000);

  afterAll(async () => {
    await app.close();
    const { evalDataSource } = await import('../src/data-source.js');
    if (evalDataSource.isInitialized) await evalDataSource.destroy();
  });

  it(
    'runs a 2-cell run through the real enqueue -> BullMQ process -> finalize -> SSE pipeline; ' +
      'finalize() computes COMPLETED (not all-ERRORED) from real run_cells rows',
    async () => {
      const testCaseId = uuidv7();
      // Known modelIds in the static cost-rate table (src/costCalculator/
      // cost-rates.ts) — an unrecognized modelId fails the pre-flight cost
      // ceiling closed (400) before any cell is even created.
      await insertTestCase(ds, testCaseId, [
        { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-haiku-4-5' },
        { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-4-6' },
      ]);

      // One cell will PASS (matches expectedJson), the other FAILS (doesn't).
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ ok: true }),
        tokens: { in: 10, out: 5 },
      });
      mockDriver.queueResponse({
        toolCalls: [],
        textContent: JSON.stringify({ ok: false }),
        tokens: { in: 10, out: 5 },
      });

      const runRes = await request(app.getHttpServer() as http.Server)
        .post(`/test-cases/${testCaseId}/run`)
        .set('Authorization', INTERNAL_AUTH_HEADER)
        .expect(202);
      const runId = (runRes.body as { runId: string }).runId;

      const finalRun = await pollUntilTerminal(app, runId);

      // finalize()'s real CASE expression: FAILED only when erroredCells ===
      // totalCells; here erroredCells is 0, so COMPLETED — even though one
      // cell FAILED — proving the real SQL (not a mock) computed this.
      expect(finalRun.status).toBe(EvalRunStatusENUM.COMPLETED);
      expect(finalRun.totalCells).toBe(2);
      expect(finalRun.completedCells).toBe(2);
      expect(finalRun.passedCells).toBe(1);
      expect(finalRun.failedCells).toBe(1);
      expect(finalRun.erroredCells).toBe(0);

      // The real worker counter-increment UPDATEs (not finalize alone) must
      // also have left the cells table itself in the right terminal state.
      const cellsRes = await request(app.getHttpServer() as http.Server)
        .get(`/runs/${runId}/cells`)
        .set('Authorization', INTERNAL_AUTH_HEADER)
        .expect(200);
      const cells = (
        cellsRes.body as {
          items: Array<{ status: EvalRunCellStatusENUM }>;
        }
      ).items;
      expect(cells).toHaveLength(2);
      expect(
        cells.filter((c) => c.status === EvalRunCellStatusENUM.PASSED),
      ).toHaveLength(1);
      expect(
        cells.filter((c) => c.status === EvalRunCellStatusENUM.FAILED),
      ).toHaveLength(1);

      // Both mock invocations actually happened (proves the real BullMQ
      // workers, not a stub, drove the driver calls).
      expect(mockDriver.invocations).toHaveLength(2);
    },
    30_000,
  );

  it('a SKIPPED sibling still satisfies the finalize gate, and the short-circuit UPDATE runs for real', async () => {
    // Two raw-SQL paths in eval-cell.worker.ts that no test ever ran against a
    // real Postgres:
    //   1. isRunTerminal()'s terminal-status set — SKIPPED (CostGuard-drained)
    //      was missing from it, so a run holding one could never finalize and
    //      stayed RUNNING until the next service restart.
    //   2. shortCircuitSlice()'s claimable-status filter, now parameterized
    //      from NON_TERMINAL_CELL_STATUSES instead of an inline SQL literal —
    //      only a real DB proves that statement still parses and executes.
    // Cells are seeded directly and process() is invoked directly so the live
    // BullMQ workers this suite boots don't race the assertions.
    const { EvalCellAnthropicWorker } =
      await import('../src/workers/eval-cell.worker.js');
    const { DriverError } = await import('../src/llmMcpClient/errors.js');

    const testCaseId = uuidv7();
    const runId = uuidv7();
    const authFailCellId = uuidv7();
    await insertTestCase(ds, testCaseId, [
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-haiku-4-5' },
      { provider: EvalProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-4-6' },
    ]);
    await ds.query(
      `INSERT INTO runs (
           id, "testCaseId", "testCaseSnapshot", kind, status,
           "totalCells", "completedCells", "passedCells", "failedCells", "erroredCells",
           "totalCostUsd", "createdAt"
         ) VALUES (
           $1, $2,
           '{"evalType":"JSON_EXACT","expectedJson":{"ok":true},"evalPrompt":null,
             "systemPrompt":"sys","userPrompt":"user","inputData":"{}"}'::jsonb,
           'MANUAL', 'RUNNING', 2, 0, 0, 0, 0, 0, now()
         )`,
      [runId, testCaseId],
    );
    await ds.query(
      `INSERT INTO run_cells (id, "runId", provider, "modelId", status, "tokensIn", "tokensOut", "latencyMs", attempt, "createdAt")
         VALUES ($1, $2, $3, 'claude-haiku-4-5', 'PENDING', 0, 0, 0, 0, now())`,
      [authFailCellId, runId, EvalProviderENUM.ANTHROPIC],
    );
    // The CostGuard-drained sibling. It is terminal, so nothing may re-claim
    // it and the run must be free to finalize once the other cell resolves.
    await ds.query(
      `INSERT INTO run_cells (id, "runId", provider, "modelId", status, "tokensIn", "tokensOut", "latencyMs", attempt, "createdAt")
         VALUES ($1, $2, $3, 'claude-sonnet-4-6', 'SKIPPED', 0, 0, 0, 0, now())`,
      [uuidv7(), runId, EvalProviderENUM.ANTHROPIC],
    );

    mockDriver.queueError(
      new DriverError('PROVIDER_AUTH_FAIL', 'Invalid API key'),
    );
    const worker = app.get(EvalCellAnthropicWorker);
    await worker.process({
      data: { cellId: authFailCellId, runId, attempt: 0 },
      attemptsMade: 0,
      opts: { attempts: 3 },
    } as never);

    const cells = await ds.query<
      Array<{ id: string; status: string; errorCode: string | null }>
    >(`SELECT id, status, "errorCode" FROM run_cells WHERE "runId" = $1`, [
      runId,
    ]);
    const authFailCell = cells.find((c) => c.id === authFailCellId);
    expect(authFailCell?.status).toBe(EvalRunCellStatusENUM.ERRORED);
    expect(authFailCell?.errorCode).toBe('PROVIDER_AUTH_FAIL');
    // The short-circuit UPDATE ran (no SQL error) and left the terminal
    // sibling exactly as it was.
    const skipped = cells.find((c) => c.id !== authFailCellId);
    expect(skipped?.status).toBe(EvalRunCellStatusENUM.SKIPPED);
    expect(skipped?.errorCode).toBeNull();

    // The finalize job the worker enqueued is processed by the real finalize
    // worker: pre-fix the SKIPPED cell never counted toward the gate, no
    // finalize was ever enqueued, and this poll would time out with RUNNING.
    const finalRun = await pollUntilTerminal(app, runId);
    expect(finalRun.status).toBe(EvalRunStatusENUM.COMPLETED);
    expect(finalRun.erroredCells).toBe(1);
  }, 30_000);

  it('boot-time reconciler resolves a crash-recovered run to COMPLETED (not force-FAILED) from real run_cells rows (EVALSVC-BUG-005 regression, real SQL)', async () => {
    // Seed a run that looks like it crashed mid-flight: 9 cells PASSED, 1
    // still RUNNING (the worker was suspended mid-invoke when the process
    // died), status still RUNNING. Insert this BEFORE booting a second,
    // independent app instance so its StartupReconciler
    // (onApplicationBootstrap) runs its real SQL against these rows.
    const testCaseId = uuidv7();
    const runId = uuidv7();
    const models = Array.from({ length: 10 }, (_, i) => ({
      provider: EvalProviderENUM.ANTHROPIC,
      modelId: `m-${i}`,
    }));
    await insertTestCase(ds, testCaseId, models);
    await ds.query(
      `INSERT INTO runs (
           id, "testCaseId", "testCaseSnapshot", kind, status,
           "totalCells", "completedCells", "passedCells", "failedCells", "erroredCells",
           "totalCostUsd", "createdAt"
         ) VALUES ($1, $2, '{}'::jsonb, 'MANUAL', 'RUNNING', 10, 0, 0, 0, 0, 0, now())`,
      [runId, testCaseId],
    );
    for (let i = 0; i < 9; i++) {
      await ds.query(
        `INSERT INTO run_cells (id, "runId", provider, "modelId", status, "tokensIn", "tokensOut", "latencyMs", attempt, "createdAt")
           VALUES ($1, $2, $3, $4, 'PASSED', 0, 0, 0, 0, now())`,
        [uuidv7(), runId, EvalProviderENUM.ANTHROPIC, `m-${i}`],
      );
    }
    await ds.query(
      `INSERT INTO run_cells (id, "runId", provider, "modelId", status, "tokensIn", "tokensOut", "latencyMs", attempt, "createdAt")
         VALUES ($1, $2, $3, $4, 'RUNNING', 0, 0, 0, 0, now())`,
      [uuidv7(), runId, EvalProviderENUM.ANTHROPIC, 'm-9'],
    );

    // Boot a second, independent app instance against the SAME (already-
    // migrated) DB — its StartupReconciler.onApplicationBootstrap() runs
    // once, for real, against the rows just seeded above.
    const { AppModule: AppModule2 } = await import('../src/app.module.js');
    const moduleRef2 = await Test.createTestingModule({
      imports: [AppModule2],
    }).compile();
    const app2 = moduleRef2.createNestApplication();
    app2.enableShutdownHooks();
    try {
      await app2.init();

      const [runRow] = await ds.query<
        Array<{
          status: string;
          erroredCells: number;
          passedCells: number;
          completedCells: number;
        }>
      >(
        `SELECT status, "erroredCells", "passedCells", "completedCells" FROM runs WHERE id = $1`,
        [runId],
      );

      // BUG-005: pre-fix, failTerminalRuns() force-set status='FAILED'
      // unconditionally for every run matching the NOT EXISTS guard. Here
      // 9/10 cells PASSED and only 1 was ERRORED by the reconciler itself —
      // erroredCells (1) !== totalCells (10), so the real fixed SQL must
      // compute COMPLETED.
      expect(runRow.status).toBe(EvalRunStatusENUM.COMPLETED);
      expect(Number(runRow.passedCells)).toBe(9);
      expect(Number(runRow.erroredCells)).toBe(1);
      expect(Number(runRow.completedCells)).toBe(10);
    } finally {
      await app2.close();
    }
  }, 30_000);
});
