import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

@ApiTags('health')
@Controller()
export class HealthController {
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
      throw new ServiceUnavailableException(
        `Database not ready: ${(err as Error).message}`,
      );
    }
    return { status: 'ok' };
  }
}
