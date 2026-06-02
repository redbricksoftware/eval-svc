import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module.js';
import { evalDataSource } from '../src/data-source.js';

/**
 * N11: shared e2e bring-up that mirrors the production pipe config in
 * `src/main.ts` (`whitelist + transform + forbidNonWhitelisted`), so suites
 * don't each hand-roll a slightly different ValidationPipe and drift from the
 * real request-validation behavior.
 *
 * Rebuilds the test DB schema the way prod does (dropDatabase + runMigrations,
 * NOT synchronize) before booting AppModule. The central guard in
 * `e2e-setup.ts` has already asserted DB_NAME=kineticflux_eval_test, and
 * EVAL_DISABLE_WORKERS=true keeps the BullMQ processors out of e2e.
 *
 * Suites that diverge intentionally keep their own bring-up:
 *  - `cell-loop.e2e` needs a real HTTP listener (`app.listen(0)`) for the MCP
 *    loopback and a transform-only pipe.
 *  - `app.e2e` exercises `applySecurityMiddleware` instead.
 *  - the latest-batch / dry-run / run-cells-add suites pre-date this helper and
 *    deliberately omit `transform`; leave them be to avoid churn.
 */
export async function bootstrapTestApp(): Promise<INestApplication> {
  if (!evalDataSource.isInitialized) await evalDataSource.initialize();
  await evalDataSource.dropDatabase();
  await evalDataSource.runMigrations();

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = moduleRef.createNestApplication();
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
