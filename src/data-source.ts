import { DataSource } from 'typeorm';
import { config } from 'dotenv';
import { TestCaseEntity } from './test-cases/entities/test-case.entity.js';
import { RunEntity } from './runs/entities/run.entity.js';
import { RunCellEntity } from './run-cells/entities/run-cell.entity.js';
import { EvalSettingsEntity } from './settings/entities/eval-settings.entity.js';
import { EvalAttachmentEntity } from './attachments/entities/eval-attachment.entity.js';
import { EvalApiKeyEntity } from './mcp/entities/eval-api-key.entity.js';
import { MIGRATIONS } from './migrations/index.js';

config();

// M5/M6: eval-svc runs a SINGLE Postgres and a SINGLE service instance. There
// is no read replica — the previous `DB_READ_NAME` env was dead config (no
// 'read' DataSource ever consumed it) and gave false safety, so it was removed
// from the test scripts + CI. The in-process SSE bus (src/sse/sse-event-bus.ts,
// a per-process Map<runId, Subject>) is per-instance BY DESIGN and only works
// single-replica. Revisit both — a Redis-backed SSE bus (the runner's pattern)
// and an actual read replica with TypeORM `replication` — only when scale
// demands horizontal eval-svc instances. Until then, keep this single
// connection.
const isTest = process.env.NODE_ENV === 'test';

/**
 * Env-overridable positive-integer parse with a fallback default. Exported
 * (mirrors eval-queue.module.ts's buildBullRootConfig) so the parsing rules
 * are unit-testable without constructing a real DataSource / touching Postgres.
 */
export function positiveIntEnv(key: string, fallback: number): number {
  const raw = process.env[key];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// RES-EVAL-3: without these, a wedged/degraded-but-not-fully-down Postgres
// (lock contention, a slow query) can hang a request or a reconciler tick
// indefinitely — eval-svc had no query- or connection-level cutoff of its own
// and relied entirely on svc's proxy timeout as the only backstop.
// `statement_timeout` is a real `pg` client option (passed through to `SET
// statement_timeout` on connect); `connectionTimeoutMillis` bounds how long a
// new pool connection attempt waits before giving up.
const DB_STATEMENT_TIMEOUT_MS = positiveIntEnv(
  'DB_STATEMENT_TIMEOUT_MS',
  30_000,
);
const DB_CONNECT_TIMEOUT_MS = positiveIntEnv('DB_CONNECT_TIMEOUT_MS', 10_000);

export const evalDataSource = new DataSource({
  type: 'postgres',
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USER ?? 'postgres',
  password: process.env.DB_PASSWORD ?? '',
  database:
    process.env.DB_NAME ??
    (isTest ? 'kineticflux_eval_test' : 'kineticflux_eval'),
  entities: [
    TestCaseEntity,
    RunEntity,
    RunCellEntity,
    EvalSettingsEntity,
    EvalAttachmentEntity,
    EvalApiKeyEntity,
  ],
  migrations: MIGRATIONS,
  migrationsRun: false,
  synchronize: false,
  logging: process.env.DB_LOGGING === 'true',
  extra: {
    statement_timeout: DB_STATEMENT_TIMEOUT_MS,
    connectionTimeoutMillis: DB_CONNECT_TIMEOUT_MS,
  },
});
