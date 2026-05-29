import { DataSource } from 'typeorm';
import { config } from 'dotenv';
import { TestCaseEntity } from './test-cases/entities/test-case.entity.js';
import { RunEntity } from './runs/entities/run.entity.js';
import { RunCellEntity } from './run-cells/entities/run-cell.entity.js';
import { EvalSettingsEntity } from './settings/entities/eval-settings.entity.js';
import { MIGRATIONS } from './migrations/index.js';

config();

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
