import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { EVAL_RUN_FINALIZE_QUEUE } from '../workers/eval-cell-queue.service.js';
import { EVAL_CELL_TIMEOUT_MS } from '../llmMcpClient/cell-timeout.js';
import { RunsService } from '../runs/runs.service.js';
import { LostCellRecovery } from './lost-cell-recovery.service.js';
import { RunCompletedNotifier } from './run-completed-notifier.service.js';

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Redis lease key for this sweep. Fixed/exported (not composed ad hoc
 * elsewhere — redis-key-constants convention) so a future caller that needs
 * to inspect/clear the lease imports this constant instead of re-typing the
 * literal.
 */
export const PERIODIC_RECONCILER_LEASE_KEY =
  'eval-svc:periodic-reconciler:lease';

/**
 * Narrow, locally-typed view of the ioredis SET NX PX overload — see the cast
 * site in {@link PeriodicReconciler.acquireLease} for why bullmq's own
 * `IRedisClient.set()` type is too narrow (no NX) even though the runtime
 * adapter supports it.
 */
interface LeaseCapableRedisClient {
  set(
    key: string,
    value: string,
    flag1: 'PX',
    ttlMs: number,
    flag2: 'NX',
  ): Promise<'OK' | null>;
}

/**
 * RES-EVAL-3: StartupReconciler only runs `OnApplicationBootstrap` — it has no
 * way to recover a run left stuck RUNNING by a live-process failure that
 * doesn't restart the process, most concretely: `eval-run-finalize`'s BullMQ
 * job exhausts its 3 retry attempts (e.g. a >14s DB blip spanning all 3
 * backoff windows) after every one of the run's cells already reached a
 * terminal status. Nothing ever re-enqueues that finalize job, so the run
 * shows RUNNING forever and its SSE subscribers heartbeat with no terminal
 * frame.
 *
 * This periodic sweep re-runs the SAME finalize query StartupReconciler and
 * the live finalize worker use — `RunsService.finalizeRuns` — rather than
 * re-implementing any of that SQL. `finalizeRuns({ allRunning: true })`'s own
 * NOT EXISTS guard excludes any run with a PENDING/RUNNING cell. The `olderThanMs`
 * age gate (default 2x EVAL_CELL_TIMEOUT_MS) exists purely so this sweep can never
 * race a finalize job that is still plausibly in flight for a run whose last
 * cell JUST completed — see finalizeRuns' `lastCellCompletedAt` predicate.
 *
 * A run whose cell is lost is for LostCellRecovery, which runs first
 * (eval-svc-012-05). It is not StartupReconciler's recovery: that one ends every
 * RUNNING cell, which is right only before the workers start.
 *
 * Single-replica by design (eval-svc has no read replica / horizontal
 * scale-out — see data-source.ts), so the Redis SET NX PX lease below is
 * cheap defense-in-depth against a future multi-replica deployment, not a
 * requirement for correctness today. A Redis outage SKIPS the tick with a
 * warn (never throws) — the boot reconciler remains the backstop for a
 * restart, and the next tick simply retries.
 */
@Injectable()
export class PeriodicReconciler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PeriodicReconciler.name);
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private readonly intervalMs: number;
  private readonly staleAfterMs: number;
  /**
   * Lease TTL must be strictly UNDER the tick interval. With no release call,
   * a TTL >= intervalMs would leave THIS pod's own still-live lease blocking
   * its own next SET NX at the following tick, so every other tick would be
   * skipped forever (the exact bug documented on token-svc's
   * tryAcquireCronLease). Leaving a comfortable margin (min half the interval)
   * also bounds how long a crashed/killed pod's dangling lease blocks a
   * successor.
   */
  private readonly leaseTtlMs: number;

  constructor(
    @InjectQueue(EVAL_RUN_FINALIZE_QUEUE)
    private readonly finalizeQueue: Queue,
    private readonly runsService: RunsService,
    private readonly notifier: RunCompletedNotifier,
    private readonly lostCells: LostCellRecovery,
  ) {
    this.intervalMs = PeriodicReconciler.resolveIntervalMs();
    this.staleAfterMs = 2 * EVAL_CELL_TIMEOUT_MS;
    this.leaseTtlMs = PeriodicReconciler.resolveLeaseTtlMs(this.intervalMs);
  }

  static resolveIntervalMs(): number {
    const raw = process.env.RECONCILE_INTERVAL_MS;
    if (!raw) return DEFAULT_INTERVAL_MS;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_INTERVAL_MS;
  }

  /**
   * Derives a lease TTL that is ALWAYS strictly under `intervalMs` (see the
   * invariant documented on `leaseTtlMs` above). The original formula —
   * `max(1000, min(intervalMs - 5000, floor(intervalMs / 2)))` — used a fixed
   * 1000ms absolute floor that could equal or exceed a short intervalMs (e.g.
   * a 1s tick, as used in this class's own test suite), silently reproducing
   * the "every-other-tick skipped forever" bug the comment warns against. A
   * follow-up fix here still used a fixed 100ms floor (same failure mode
   * below ~100ms), then a bare `Math.max(1, ...)` floor — which is scale-free
   * for every intervalMs the class's own tests exercise, but still equals
   * `intervalMs` exactly at the pathological `intervalMs === 1` (the only
   * value where `Math.max(1, ...)` and `intervalMs` themselves coincide).
   * The explicit `Math.min(candidate, intervalMs - 1)` below is the actual
   * proof of the invariant for every positive integer intervalMs, not just
   * the realistic range this class will ever be configured with — a 1ms
   * RECONCILE_INTERVAL_MS is nonsensical, but the invariant this comment
   * claims should not depend on nobody ever setting it.
   */
  static resolveLeaseTtlMs(intervalMs: number): number {
    const margin = Math.min(5000, Math.floor(intervalMs / 4));
    const underInterval = intervalMs - margin - 1;
    const halfInterval = Math.floor(intervalMs / 2);
    const candidate = Math.max(1, Math.min(halfInterval, underInterval));
    return Math.min(candidate, intervalMs - 1);
  }

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    // Overlap guard: a sweep that somehow outran the interval (a very slow
    // finalize UPDATE, or many finalized runs' SSE emits) must not start a
    // second concurrent sweep on the next timer fire.
    if (this.inFlight) {
      this.logger.warn(
        'Periodic reconciler: previous tick still in flight, skipping this one',
      );
      return;
    }
    this.inFlight = true;
    try {
      const leased = await this.acquireLease();
      if (!leased) return;

      const recoveredRunIds = await this.recoverLostCells();
      const finalizedRunIds = await this.runsService.finalizeRuns({
        allRunning: true,
        olderThanMs: this.staleAfterMs,
      });

      for (const runId of [...recoveredRunIds, ...finalizedRunIds]) {
        try {
          await this.notifier.emit(runId);
        } catch (err) {
          this.logger.error(
            `Periodic reconciler: failed to emit RUN_COMPLETED for finalized run ${runId} ` +
              `(the run IS finalized in the DB; only the live SSE frame was lost): ${this.describeError(err)}`,
            err instanceof Error ? err.stack : undefined,
          );
        }
      }

      if (finalizedRunIds.length > 0) {
        this.logger.warn(
          `Periodic reconciler: finalized ${finalizedRunIds.length} run(s) stuck RUNNING ` +
            `with all-terminal cells whose last cell completed over ${this.staleAfterMs}ms ago ` +
            '(the finalize job likely exhausted its retry budget)',
        );
      }
    } catch (err) {
      // Never let a tick failure escape — this runs on a bare setInterval with
      // no caller to catch a rejection; an uncaught one here would surface as
      // an unhandledRejection and (per process-guards.ts) kill the process.
      this.logger.error(
        `Periodic reconciler tick failed (best-effort — will retry next tick): ${this.describeError(err)}`,
        err instanceof Error ? err.stack : undefined,
      );
    } finally {
      this.inFlight = false;
    }
  }

  /** A failure must not keep the tick from finalizing stuck runs. */
  private async recoverLostCells(): Promise<string[]> {
    try {
      return await this.lostCells.recover();
    } catch (err) {
      this.logger.error(
        `Periodic reconciler: could not look for lost cells: ${this.describeError(err)}`,
        err instanceof Error ? err.stack : undefined,
      );
      return [];
    }
  }

  /**
   * SET NX PX — this pod proceeds only if it wins the lease. A Redis error
   * (not "another pod holds it", the SET call itself failing) is treated
   * identically to losing the race: log a warn and skip this tick. Never
   * throws.
   */
  private async acquireLease(): Promise<boolean> {
    try {
      // bullmq's IRedisClient.set() type only declares the structured-options
      // form (`{PX?, EX?}` — no NX; node_modules/bullmq's redis-client.d.ts),
      // but its ioredis adapter is explicitly backward-compatible with native
      // ioredis varargs at runtime: a string 3rd argument bypasses the
      // structured-options branch and spreads every remaining argument
      // straight through to the real client's `.set(...args)` unchanged
      // (node_modules/bullmq/dist/{cjs,esm}/classes/ioredis-client.js
      // `overrides.set`). This cast widens the TYPE to that documented,
      // verified runtime behavior — it is not a blind escape hatch — so the
      // call below really does issue one atomic SET NX PX round-trip.
      const client = (await this.finalizeQueue.getBackend()
        .client) as unknown as LeaseCapableRedisClient;
      const result = await client.set(
        PERIODIC_RECONCILER_LEASE_KEY,
        '1',
        'PX',
        this.leaseTtlMs,
        'NX',
      );
      if (result !== 'OK') {
        this.logger.debug(
          'Periodic reconciler: another instance holds the lease, skipping this tick',
        );
        return false;
      }
      return true;
    } catch (err) {
      this.logger.warn(
        `Periodic reconciler: Redis unreachable, skipping this tick (the boot reconciler still covers a restart): ${this.describeError(err)}`,
      );
      return false;
    }
  }

  private describeError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }
}
