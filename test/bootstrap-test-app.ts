import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module.js';
import { applyBodyParsers } from '../src/create-app.js';
import { evalDataSource } from '../src/data-source.js';

/**
 * Resets the e2e test DB to a clean, current-schema state. Two paths:
 *  - Schema stale/absent (pending migrations, incl. a brand-new empty DB on a
 *    worker's first suite): full rebuild, exactly like prod bring-up
 *    (dropDatabase + runMigrations, NOT synchronize — memory: "TypeORM
 *    synchronize masks migration ordering").
 *  - Schema current: TRUNCATE every table (except the migrations bookkeeping
 *    table) instead — behavior-equivalent to drop+migrate for suite isolation,
 *    but skips a full schema rebuild. This is the common case once a worker's
 *    DB has been migrated once (Step 3, per-worker DBs).
 */
export async function resetTestDb(): Promise<void> {
  if (!evalDataSource.isInitialized) await evalDataSource.initialize();
  if (await evalDataSource.showMigrations()) {
    await evalDataSource.dropDatabase();
    await evalDataSource.runMigrations();
  } else {
    const tables = await evalDataSource.query<Array<{ tablename: string }>>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'migrations'`,
    );
    if (tables.length > 0) {
      await evalDataSource.query(
        `TRUNCATE TABLE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`,
      );
    }
  }
}

/**
 * N11: shared e2e bring-up that mirrors the production pipe config in
 * `src/main.ts` (`whitelist + transform + forbidNonWhitelisted`), so suites
 * don't each hand-roll a slightly different ValidationPipe and drift from the
 * real request-validation behavior.
 *
 * Rebuilds the test DB schema via `resetTestDb()` before booting AppModule.
 * The central guard in `e2e-setup.ts` has already asserted the DB name, and
 * EVAL_DISABLE_WORKERS=true keeps the BullMQ processors out of e2e.
 *
 * Suites that diverge intentionally keep their own bring-up:
 *  - `cell-loop.e2e` needs a real HTTP listener (`app.listen(0)`) for the MCP
 *    loopback and a transform-only pipe.
 *  - `app.e2e` exercises `applySecurityMiddleware` instead.
 *  - the latest-batch / dry-run / run-cells-add suites pre-date this helper and
 *    deliberately omit `transform`; leave them be to avoid churn.
 * All five now call `resetTestDb()` in place of hand-rolled drop+migrate.
 */
export async function bootstrapTestApp(): Promise<INestApplication> {
  await resetTestDb();

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = moduleRef.createNestApplication({ bodyParser: false });
  applyBodyParsers(app);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );
  await app.init();
  return app;
}
