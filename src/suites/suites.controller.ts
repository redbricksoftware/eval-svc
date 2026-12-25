import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { SuiteSummaryDTO } from '@redbricksoftware/eval-svc-sdk/types';
import { SuitesService } from './suites.service.js';

@ApiTags('suites')
@Controller('suites')
export class SuitesController {
  constructor(private readonly service: SuitesService) {}

  @Get('summary')
  @ApiOperation({
    summary:
      'Aggregate per-model pass rate, error rate, avg latency, and total cost across the latest run of test cases carrying the given tag',
  })
  getSummary(@Query('tag') tag: string | undefined): Promise<SuiteSummaryDTO> {
    return this.service.getSummary(tag);
  }
}
