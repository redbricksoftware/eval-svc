import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import {
  CreateEvalTestCaseDTO,
  EvalTestCaseDTO,
  UpdateEvalTestCaseDTO,
  CloneEvalTestCaseDTO,
} from '@kineticflux/shared-dto/dist/eval/eval-test-case.dto';
import { EvalDryRunRequestDTO } from '@kineticflux/shared-dto/dist/eval/eval-dry-run.dto';
import { EvalRunCellDTO } from '@kineticflux/shared-dto/dist/eval/eval-run-cell.dto';
import { TestCasesService } from './test-cases.service';
import { DryRunService } from './dry-run.service';
import { DryRunCostGuardError } from '../costCalculator/dry-run-cost-guard';

/**
 * NOTE: Auth is intentionally absent in Plan 1. Routes accept an `X-User-Id` header that the svc
 * proxy will populate from the validated JWT in Plan 5. For now the header is trusted as-is.
 */
@ApiTags('test-cases')
@ApiHeader({
  name: 'x-user-id',
  description: 'User ID forwarded by svc proxy from JWT',
  required: false,
})
@Controller('test-cases')
export class TestCasesController {
  constructor(
    private readonly service: TestCasesService,
    private readonly dryRunService: DryRunService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Create a new test case (with its tools)' })
  @ApiOkResponse({ type: EvalTestCaseDTO })
  create(
    @Body() dto: CreateEvalTestCaseDTO,
    @Headers('x-user-id') userId: string | undefined,
  ) {
    return this.service.create(dto, userId ?? null);
  }

  @Get()
  @ApiOperation({ summary: 'List test cases with cursor pagination' })
  findAll(
    @Query('tags') tags: string | undefined,
    @Query('enabledOnly') enabledOnly: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
  ) {
    return this.service.findAll({
      tags: tags
        ? tags
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined,
      enabledOnly: enabledOnly === 'true',
      limit: limit ? Number(limit) : undefined,
      cursor: cursor || undefined,
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get one test case by id (with tools)' })
  @ApiOkResponse({ type: EvalTestCaseDTO })
  findById(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.service.findById(id);
  }

  @Patch(':id')
  @ApiOperation({
    summary: 'Update a test case (passing tools[] replaces them)',
  })
  @ApiOkResponse({ type: EvalTestCaseDTO })
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateEvalTestCaseDTO,
    @Headers('x-user-id') userId: string | undefined,
  ) {
    return this.service.update(id, dto, userId ?? null);
  }

  @Post(':id/clone')
  @ApiOperation({ summary: 'Deep-clone a test case under a new name' })
  @ApiOkResponse({ type: EvalTestCaseDTO })
  clone(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: CloneEvalTestCaseDTO,
    @Headers('x-user-id') userId: string | undefined,
  ) {
    return this.service.clone(id, dto.name, userId ?? null);
  }

  @Post(':id/dry-run')
  @ApiOperation({
    summary:
      'Run one cell synchronously against a (provider, model). No DB row persisted.',
  })
  @ApiOkResponse({ type: EvalRunCellDTO })
  async dryRun(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: EvalDryRunRequestDTO,
  ): Promise<EvalRunCellDTO> {
    try {
      return await this.dryRunService.run({
        testCaseId: id,
        provider: dto.provider,
        modelId: dto.modelId,
        inputs: dto.inputs,
      });
    } catch (e) {
      if (e instanceof DryRunCostGuardError) {
        throw new BadRequestException({
          code: 'ESTIMATE_TOO_HIGH',
          message: e.message,
          estimatedUsd: e.estimatedUsd,
          ceilingUsd: e.ceilingUsd,
        });
      }
      throw e;
    }
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a test case (cascades tools)' })
  delete(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.service.delete(id);
  }
}
