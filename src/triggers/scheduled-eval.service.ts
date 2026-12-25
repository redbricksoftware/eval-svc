import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { LessThanOrEqual, Repository } from 'typeorm';
import { EvalRunKindENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { TestCaseEntity } from '../test-cases/entities/test-case.entity.js';
import { RunsService } from '../runs/runs.service.js';
import { EVAL_RUN_FINALIZE_QUEUE } from '../workers/eval-cell-queue.service.js';
import { computeNextCronRun } from './cron-schedule.js';

const DEFAULT_TICK_MS = 30_000;
const DUE_BATCH_LIMIT = 25;

export const SCHEDULED_EVAL_LEASE_KEY = 'eval-svc:scheduled-eval:lease';

interface LeaseCapableRedisClient {
  set(
    key: string,
    value: string,
    flag1: 'PX',
    ttlMs: number,
    flag2: 'NX',
  ): Promise<'OK' | null>;
}

@Injectable()
export class ScheduledEvalService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ScheduledEvalService.name);
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private readonly intervalMs: number;
  private readonly leaseTtlMs: number;

  constructor(
    @InjectRepository(TestCaseEntity)
    private readonly testCases: Repository<TestCaseEntity>,
    private readonly runsService: RunsService,
    @InjectQueue(EVAL_RUN_FINALIZE_QUEUE)
    private readonly finalizeQueue: Queue,
  ) {
    this.intervalMs = ScheduledEvalService.resolveTickMs();
    this.leaseTtlMs = Math.max(
      1,
      Math.min(this.intervalMs - 1, Math.floor(this.intervalMs / 2)),
    );
  }

  static resolveTickMs(): number {
    const raw = process.env.EVAL_SCHEDULE_TICK_MS;
    if (!raw) return DEFAULT_TICK_MS;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_TICK_MS;
  }

  onModuleInit(): void {
    if (
      process.env.EVAL_DISABLE_WORKERS === 'true' ||
      process.env.NODE_ENV === 'test'
    ) {
      return;
    }
    this.timer = setInterval(() => {
      void this.runTickWithGuards();
    }, this.intervalMs);
    this.timer.unref?.();
    this.logger.log(
      `ScheduledEvalService started (interval=${this.intervalMs}ms)`,
    );
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async acquireLease(): Promise<boolean> {
    try {
      const client = (await this.finalizeQueue.getBackend()
        .client) as unknown as LeaseCapableRedisClient;
      const res = await client.set(
        SCHEDULED_EVAL_LEASE_KEY,
        String(Date.now()),
        'PX',
        this.leaseTtlMs,
        'NX',
      );
      return res === 'OK';
    } catch (err) {
      this.logger.warn(
        `ScheduledEvalService skipping tick (Redis lease unavailable): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
  }

  private async runTickWithGuards(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const leased = await this.acquireLease();
      if (!leased) return;
      await this.tick(new Date());
    } catch (err) {
      this.logger.warn(
        `ScheduledEvalService tick failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    } finally {
      this.inFlight = false;
    }
  }

  async tick(now: Date = new Date()): Promise<number> {
    const due = await this.testCases.find({
      where: {
        enabled: true,
        scheduleEnabled: true,
        nextScheduledRunAt: LessThanOrEqual(now),
      },
      order: { nextScheduledRunAt: 'ASC' },
      take: DUE_BATCH_LIMIT,
    });

    let triggered = 0;
    for (const tc of due) {
      if (!tc.scheduleCron || !tc.nextScheduledRunAt) continue;

      let nextRun: Date;
      try {
        nextRun = computeNextCronRun(tc.scheduleCron, now);
      } catch (err) {
        this.logger.warn(
          `Disabling invalid cron schedule on test case ${tc.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        await this.testCases.update(
          { id: tc.id },
          { scheduleEnabled: false, nextScheduledRunAt: null },
        );
        continue;
      }

      // Optimistic claim: only one worker advances nextScheduledRunAt for this slot.
      const claim = await this.testCases.update(
        { id: tc.id, nextScheduledRunAt: tc.nextScheduledRunAt },
        { nextScheduledRunAt: nextRun },
      );
      if ((claim.affected ?? 0) === 0) continue;

      try {
        if (await this.runsService.hasActiveRun(tc.id)) {
          this.logger.log(
            `Skipping scheduled run for test case ${tc.id} (previous run still active)`,
          );
          continue;
        }
        await this.runsService.createForTestCase(
          tc.id,
          null,
          EvalRunKindENUM.SCHEDULED,
        );
        triggered += 1;
      } catch (err) {
        this.logger.warn(
          `Scheduled run failed for test case ${tc.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    return triggered;
  }
}
