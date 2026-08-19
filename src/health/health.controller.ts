import {
  Controller,
  Get,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RedisHealthService } from '../workers/redis-health.service.js';

@ApiTags('health')
@Controller()
export class HealthController {
  private readonly log = new Logger(HealthController.name);

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly redisHealth: RedisHealthService,
  ) {}

  @Get('healthz')
  @ApiOperation({ summary: 'Liveness probe' })
  liveness() {
    return { status: 'ok' };
  }

  @Get('health')
  @ApiOperation({ summary: 'Legacy health endpoint' })
  health() {
    return {
      status: 'ok',
      service: 'eval-svc',
      timestamp: new Date().toISOString(),
    };
  }

  @Get('readyz')
  @ApiOperation({ summary: 'Readiness probe (DB + Redis)' })
  async readiness() {
    // RES-EVAL-2: check DB and Redis concurrently (Promise.allSettled — not
    // a short-circuiting Promise.all) so one slow/wedged dependency doesn't
    // delay reporting the other's failure, and so both reasons can be
    // evaluated independently below.
    const [dbResult, redisResult] = await Promise.allSettled([
      this.ds.query('SELECT 1'),
      this.redisHealth.ping(),
    ]);

    // H17: readyz is reachable unauthenticated. Raw DB/Redis errors can carry
    // host/IP/port detail (e.g. `connect ECONNREFUSED 10.0.4.55:5432`), so log
    // internally for operators but return a generic, distinct-per-dependency
    // message — never interpolate the raw error into the response body.
    if (dbResult.status === 'rejected') {
      this.log.error(
        'readyz DB check failed',
        (dbResult.reason as Error).stack,
      );
      throw new ServiceUnavailableException('Database not ready');
    }
    if (redisResult.status === 'rejected') {
      this.log.error(
        'readyz Redis check failed',
        (redisResult.reason as Error).stack,
      );
      throw new ServiceUnavailableException('Redis not ready');
    }
    return { status: 'ok' };
  }
}
