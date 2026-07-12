import { DataSource } from 'typeorm';
import { evalDataSource } from '../src/data-source.js';
import { MIGRATIONS } from '../src/migrations/index.js';

/**
 * Fresh-DB migration rehearsal. Builds the schema the way prod does — via
 * runMigrations(), NOT synchronize:true — so ordering bugs (an index migration
 * timestamped before its table, an enum used before CREATE TYPE, a missing
 * down(), etc.) surface here instead of in production.
 *
 * Memory: "TypeORM synchronize masks migration ordering".
 *
 * Requires EVAL_ENCRYPTION_KEY because the EncryptApiKeys migration imports the
 * crypto helper at module load. The npm `test:e2e` script sets NODE_ENV=test +
 * DB_NAME/DB_READ_NAME=kineticflux_eval_test; we set the key here defensively.
 */
describe('migrations rehearsal (fresh DB)', () => {
  let ds: DataSource;

  beforeAll(() => {
    process.env.NODE_ENV = 'test';
    process.env.DB_NAME = 'kineticflux_eval_test';
    if (!process.env.EVAL_ENCRYPTION_KEY) {
      process.env.EVAL_ENCRYPTION_KEY = '0'.repeat(64);
    }
  });

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  it('runs all migrations up then reverts them all on a fresh DB', async () => {
    // A dedicated DataSource with migrationsRun:false so we drive migrations
    // explicitly. Reuse the configured options but never synchronize.
    ds = new DataSource({
      ...evalDataSource.options,
      migrationsRun: false,
      synchronize: false,
    });
    await ds.initialize();

    // Fresh slate: drop everything, including the migrations bookkeeping table.
    await ds.query('DROP SCHEMA public CASCADE');
    await ds.query('CREATE SCHEMA public');

    // UP — surfaces ordering bugs (index before its table, enum before type).
    // Assert the EXACT migration count (not a `>= 4` floor that silently passes
    // when a migration is dropped from MIGRATIONS). This DB is shared with the
    // other e2e suites assigned to the SAME Jest worker (Step 3, per-worker
    // DBs) — a worker runs one suite at a time, so the DROP SCHEMA below
    // cannot collide with a sibling suite; suites in OTHER workers have their
    // own separate DB entirely.
    const applied = await ds.runMigrations({ transaction: 'all' });
    expect(applied.length).toBe(MIGRATIONS.length);

    // Core tables exist after up().
    const tables: Array<{ table_name: string }> = await ds.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema='public'`,
    );
    const names = tables.map((t) => t.table_name);
    expect(names).toEqual(
      expect.arrayContaining([
        'test_cases',
        'runs',
        'run_cells',
        'eval_settings',
      ]),
    );

    // DOWN — revert every migration; asserts each has a working down().
    for (let i = 0; i < applied.length; i++) {
      await ds.undoLastMigration({ transaction: 'all' });
    }

    // After full revert, the product tables are gone again.
    const afterDown: Array<{ table_name: string }> = await ds.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema='public'`,
    );
    const afterNames = afterDown.map((t) => t.table_name);
    expect(afterNames).not.toContain('test_cases');
    expect(afterNames).not.toContain('run_cells');
  }, 60_000);
});
