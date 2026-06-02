import { DataSource } from 'typeorm';
import { config } from 'dotenv';
import { TestCaseEntity } from './test-cases/entities/test-case.entity.js';
import { RunEntity } from './runs/entities/run.entity.js';
import { RunCellEntity } from './run-cells/entities/run-cell.entity.js';
import { EvalSettingsEntity } from './settings/entities/eval-settings.entity.js';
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

export const evalDataSource = new DataSource({
  type: 'postgres',
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USER ?? 'postgres',
  password: process.env.DB_PASSWORD ?? '',
  database:
    process.env.DB_NAME ??
    (isTest ? 'kineticflux_eval_test' : 'kineticflux_eval'),
  entities: [TestCaseEntity, RunEntity, RunCellEntity, EvalSettingsEntity],
  migrations: MIGRATIONS,
  migrationsRun: false,
  synchronize: false,
  logging: process.env.DB_LOGGING === 'true',
});
