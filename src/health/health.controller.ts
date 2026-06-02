import {
  Controller,
  Get,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

@ApiTags('health')
@Controller()
export class HealthController {
  private readonly log = new Logger(HealthController.name);

  constructor(@InjectDataSource() private readonly ds: DataSource) {}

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
  @ApiOperation({ summary: 'Readiness probe (DB)' })
  async readiness() {
    try {
      await this.ds.query('SELECT 1');
    } catch (err) {
      // H17: readyz is reachable unauthenticated. The raw DB error can carry
      // host/IP/port detail (e.g. `connect ECONNREFUSED 10.0.4.55:5432`), so log
      // it internally for operators but return a generic message — never
      // interpolate err.message into the response body.
      this.log.error('readyz DB check failed', (err as Error).stack);
      throw new ServiceUnavailableException('Database not ready');
    }
    return { status: 'ok' };
  }
}
