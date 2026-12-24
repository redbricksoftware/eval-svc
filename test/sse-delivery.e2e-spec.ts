import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'node:http';
import { DataSource } from 'typeorm';
import { v7 as uuidv7 } from 'uuid';
import { AppModule } from '../src/app.module.js';
import { evalDataSource } from '../src/data-source.js';
import { SseEventBus } from '../src/sse/sse-event-bus.js';
import { SSE_EVENT } from '../src/sse/sse-event-names.js';
import { INTERNAL_AUTH_HEADER } from './authHeader.js';
import { EvalRunStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-status.enum';

/**
 * M14 — SSE delivery end-to-end. The project's SSE wire-format history (memory:
 * "SSE wire format: type must live in data payload") means a regression where
 * the event `type` is on the `event:` line but NOT inside the JSON `data`
 * payload would silently break the eval-svc-ui client (it reads
 * `JSON.parse(ev.data).type`). This test subscribes to the real endpoint,
 * publishes through SseEventBus, and asserts the type lives in `data`.
 *
 * Workers are disabled in e2e (EVAL_DISABLE_WORKERS), so we drive the bus
 * directly rather than relying on a worker to publish. Event names come from the
 * imported SSE_EVENT constants — never inlined literals — so this guard tracks a
 * rename instead of asserting a stale string.
 */
interface ParsedFrame {
  event?: string;
  data?: string;
}

/** Parse raw SSE wire text into frames (event: + data: lines per blank-delimited block). */
function parseSseFrames(raw: string): ParsedFrame[] {
  return raw
    .split('\n\n')
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const frame: ParsedFrame = {};
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) frame.event = line.slice(6).trim();
        else if (line.startsWith('data:')) frame.data = line.slice(5).trim();
      }
      return frame;
    });
}

/**
 * eval-svc-06-F5: whether the accumulated SSE wire text contains a COMPLETE
 * frame whose JSON `data.type` equals `type`. Replaces the old
 * `raw.includes(<typeString>)` substring heuristic, which depended on the
 * snapshot payload literally embedding the type string and on chunk boundaries
 * not splitting that token — a flake/silent-stop risk if either changed.
 */
function hasFrameOfType(raw: string, type: string): boolean {
  return parseSseFrames(raw).some((f) => {
    if (!f.data) return false;
    try {
      return (JSON.parse(f.data) as { type?: string }).type === type;
    } catch {
      return false; // a partially-buffered (split) frame — wait for more chunks
    }
  });
}

async function insertRun(
  ds: DataSource,
  opts: { id: string; testCaseId: string; status: EvalRunStatusENUM },
): Promise<void> {
  await ds.query(
    `INSERT INTO test_cases (
       id, name, "systemPrompt", "userPrompt", "inputData",
       "evalType", models, "createdAt", "updatedAt"
     ) VALUES ($1, $2, 'sys', 'user', '{}', 'JSON_EXACT', '[]'::jsonb, now(), now())`,
    [opts.testCaseId, `tc-${opts.testCaseId}`],
  );
  await ds.query(
    `INSERT INTO runs (
       id, "testCaseId", "testCaseSnapshot", kind, status,
       "totalCells", "completedCells", "passedCells", "failedCells", "erroredCells",
       "totalCostUsd", "completedAt", "createdAt"
     ) VALUES ($1, $2, '{}'::jsonb, 'MANUAL', $3, 1, 0, 0, 0, 0, 0, NULL, now())`,
    [opts.id, opts.testCaseId, opts.status],
  );
}

describe('SSE delivery (GET /runs/:id/events) e2e (M14)', () => {
  let app: INestApplication;
  let baseUrl: string;
  let ds: DataSource;
  let bus: SseEventBus;

  beforeAll(async () => {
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
    // A real listener is required so we can open a streaming http.get against
    // the @Sse endpoint (supertest buffers and won't surface incremental frames
    // cleanly). This is the same divergence cell-loop.e2e makes.
    await app.listen(0);
    const server = app.getHttpServer() as http.Server;
    const addr = server.address();
    if (typeof addr === 'string' || !addr) throw new Error('no address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    ds = app.get(DataSource);
    bus = app.get(SseEventBus);
  });

  afterAll(async () => {
    await app.close();
    if (evalDataSource.isInitialized) await evalDataSource.destroy();
  });

  it('delivers cell.completed then run.completed with the type inside the data payload', async () => {
    const runId = uuidv7();
    const testCaseId = uuidv7();
    await insertRun(ds, {
      id: runId,
      testCaseId,
      status: EvalRunStatusENUM.RUNNING, // not terminal → snapshot is run.snapshot, stream stays open
    });

    // Open the SSE stream and collect frames until the server closes it (which
    // it does on run.completed) or a safety timeout fires.
    let published = false;
    const frames = await new Promise<ParsedFrame[]>((resolve, reject) => {
      const req = http.get(
        `${baseUrl}/runs/${runId}/events`,
        {
          headers: {
            Accept: 'text/event-stream',
            Authorization: INTERNAL_AUTH_HEADER,
          },
        },
        (res) => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            raw += chunk;
            // Once a COMPLETE run.snapshot frame has arrived (parsed, not a raw
            // substring scan), publish the live events. The snapshot is delivered
            // synchronously on subscribe.
            if (!published && hasFrameOfType(raw, SSE_EVENT.RUN_SNAPSHOT)) {
              published = true;
              bus.publish(runId, {
                type: SSE_EVENT.CELL_COMPLETED,
                data: {
                  cellId: 'cell-1',
                  status: 'PASSED',
                  passedDelta: 1,
                },
              });
              bus.publish(runId, {
                type: SSE_EVENT.RUN_COMPLETED,
                data: { runId, status: EvalRunStatusENUM.COMPLETED },
              });
            }
          });
          res.on('end', () => resolve(parseSseFrames(raw)));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      // Safety net: the server auto-completes on run.completed, but guard anyway.
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error('SSE stream did not close within timeout'));
      }, 8000);
      timer.unref();
    });

    const byType = (t: string) =>
      frames.find((f) => {
        if (!f.data) return false;
        const parsed = JSON.parse(f.data) as { type?: string };
        return parsed.type === t;
      });

    // run.snapshot primed the stream first (the run is non-terminal on connect).
    const snapshot = byType(SSE_EVENT.RUN_SNAPSHOT);
    expect(snapshot).toBeDefined();

    // cell.completed delivered, and its type is INSIDE the data JSON.
    const cell = byType(SSE_EVENT.CELL_COMPLETED);
    expect(cell).toBeDefined();
    const cellData = JSON.parse(cell!.data!) as {
      type: string;
      cellId: string;
      passedDelta: number;
    };
    expect(cellData.type).toBe(SSE_EVENT.CELL_COMPLETED);
    expect(cellData.cellId).toBe('cell-1');
    expect(cellData.passedDelta).toBe(1);
    // The type must ALSO appear on the event: line (standard SSE shape preserved).
    expect(cell!.event).toBe(SSE_EVENT.CELL_COMPLETED);

    // run.completed delivered with type-in-data; it auto-completes the stream.
    const completed = byType(SSE_EVENT.RUN_COMPLETED);
    expect(completed).toBeDefined();
    const completedData = JSON.parse(completed!.data!) as {
      type: string;
      status: string;
    };
    expect(completedData.type).toBe(SSE_EVENT.RUN_COMPLETED);
    expect(completedData.status).toBe(EvalRunStatusENUM.COMPLETED);
  });

  it('a client connecting AFTER a terminal run still learns run.completed (snapshot replay)', async () => {
    const runId = uuidv7();
    const testCaseId = uuidv7();
    await insertRun(ds, {
      id: runId,
      testCaseId,
      status: EvalRunStatusENUM.COMPLETED, // already terminal
    });

    const frames = await new Promise<ParsedFrame[]>((resolve, reject) => {
      const req = http.get(
        `${baseUrl}/runs/${runId}/events`,
        {
          headers: {
            Accept: 'text/event-stream',
            Authorization: INTERNAL_AUTH_HEADER,
          },
        },
        (res) => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (raw += chunk));
          res.on('end', () => resolve(parseSseFrames(raw)));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      const timer = setTimeout(() => {
        req.destroy();
        reject(new Error('SSE stream did not close within timeout'));
      }, 8000);
      timer.unref();
    });

    // The terminal snapshot is framed as run.completed and auto-completes.
    const completed = frames.find((f) => {
      if (!f.data) return false;
      const parsed = JSON.parse(f.data) as { type?: string };
      return parsed.type === SSE_EVENT.RUN_COMPLETED;
    });
    expect(completed).toBeDefined();
    const data = JSON.parse(completed!.data!) as {
      type: string;
      status: string;
    };
    expect(data.type).toBe(SSE_EVENT.RUN_COMPLETED);
    expect(data.status).toBe(EvalRunStatusENUM.COMPLETED);
  });
});
