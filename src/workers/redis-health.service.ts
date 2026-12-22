import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { EVAL_RUN_FINALIZE_QUEUE } from './eval-cell-queue.service.js';

const DEFAULT_PING_TIMEOUT_MS = 1000;

// bullmq's multi-backend IRedisClient abstraction (ioredis / node-redis / Bun
// — see node_modules/bullmq/.../interfaces/redis-client.d.ts) does not
// declare a raw PING command. GET on a throwaway key is the cheapest
// declared command that still round-trips to the server and proves the
// connection is live; the key never exists, so this never touches real data.
const REDIS_HEALTH_CHECK_KEY = 'eval-svc:readyz-ping';

/**
 * RES-EVAL-2: lightweight Redis reachability check for /readyz.
 *
 * Reuses the finalize queue's already-open ioredis connection
 * (`queue.getBackend().client`, bullmq's Redis escape hatch) rather than opening an 11th
 * connection to Redis (eval-svc already opens 10 independent connections for
 * its 5 Queues + 5 Workers — see eval-queue.module.ts). /readyz only needs to
 * know the shared Redis is reachable, not that one specific queue's
 * connection is healthy — any of the queues would do; the finalize queue is
 * as good as any other and always registered.
 */
@Injectable()
export class RedisHealthService {
  constructor(
    @InjectQueue(EVAL_RUN_FINALIZE_QUEUE)
    private readonly finalizeQueue: Queue,
  ) {}

  /**
   * Resolves if Redis responds within `timeoutMs`; rejects otherwise (either
   * a real client error, or a timeout — both are failures for readiness
   * purposes). Bounded with Promise.race so a wedged/degraded Redis
   * connection can't hang the /readyz request indefinitely.
   */
  async ping(timeoutMs: number = DEFAULT_PING_TIMEOUT_MS): Promise<void> {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('Redis ping timed out')),
        timeoutMs,
      );
    });
    try {
      await Promise.race([
        this.finalizeQueue
          .getBackend()
          .client.then((client) => client.get(REDIS_HEALTH_CHECK_KEY)),
        timeout,
      ]);
    } finally {
      clearTimeout(timer!);
    }
  }
}
