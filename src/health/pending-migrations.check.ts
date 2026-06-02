import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

/**
 * N1: eval-svc is migrations-only (`synchronize:false`, `migrationsRun:false`).
 * A missed `npm run migration:run` otherwise surfaces as a confusing
 * `relation … does not exist` at the FIRST request. This boot check calls
 * `dataSource.showMigrations()` (true when there are un-run migrations) and logs
 * a loud WARN so the operator notices before traffic hits.
 *
 * It deliberately does NOT throw: throwing would break the test/e2e boot flow
 * (suites drop + rebuild the schema in their own `beforeAll`, so the schema can
 * legitimately be absent at AppModule init time) and would also turn a
 * recoverable ops mistake into a crash loop. WARN-and-continue is the right
 * posture — the deploy runbook owns running migrations; this is the safety net.
 */
@Injectable()
export class PendingMigrationsCheck implements OnApplicationBootstrap {
  private readonly log = new Logger(PendingMigrationsCheck.name);

  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      const hasPending = await this.dataSource.showMigrations();
      if (hasPending) {
        this.log.warn(
          'PENDING MIGRATIONS DETECTED — un-run migrations exist. Run ' +
            '`npm run migration:run` before serving traffic, or requests will ' +
            'fail with `relation … does not exist`.',
        );
      }
    } catch (err) {
      // A failure to even check (e.g. the DB is unreachable at boot) is itself
      // worth a WARN but must not crash bootstrap.
      this.log.warn(
        `Could not check for pending migrations: ${(err as Error).message}`,
      );
    }
  }
}
