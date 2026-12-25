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
import { parseLimitParam } from '../common/parse-limit-param.js';
import { validate as uuidValidate } from 'uuid';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-sdk/types';
import {
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import {
  TestCaseDTO,
  CreateTestCaseDTO,
  UpdateTestCaseDTO,
  CloneTestCaseDTO,
} from '../dto/test-case.dto.js';
import { TestCasesService } from './test-cases.service.js';
import { UserIdHeaderPipe } from '../guards/user-id-header.pipe.js';

const userIdPipe = new UserIdHeaderPipe();

@ApiTags('test-cases')
@ApiHeader({
  name: 'X-Kf-User-Id',
  description:
    'Caller user ID set by svc proxy (svc no longer forwards Cookie; sends X-Kf-User-Id instead)',
  required: false,
})
@Controller('test-cases')
export class TestCasesController {
  constructor(private readonly service: TestCasesService) {}

  @Post()
  @ApiOperation({ summary: 'Create a new test case' })
  @ApiOkResponse({ type: TestCaseDTO })
  create(
    @Body() dto: CreateTestCaseDTO,
    @Headers('x-kf-user-id') rawUserId: string | undefined,
  ) {
    return this.service.create(dto, userIdPipe.transform(rawUserId));
  }

  @Get()
  @ApiOperation({ summary: 'List test cases with cursor pagination' })
  findAll(
    @Query('tags') tags: string | undefined,
    @Query('search') search: string | undefined,
    @Query('evalType') evalType: string | undefined,
    @Query('enabledOnly') enabledOnly: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
  ) {
    // M8: validate the evalType filter against EvalTypeENUM. An unrecognized
    // value previously flowed through as a raw string cast `as never` into the
    // where-clause and silently returned zero rows; now it's a loud 400.
    let evalTypeFilter: EvalTypeENUM | undefined;
    if (evalType) {
      if (!Object.values(EvalTypeENUM).includes(evalType as EvalTypeENUM)) {
        throw new BadRequestException(
          `invalid evalType '${evalType}'; expected one of ${Object.values(
            EvalTypeENUM,
          ).join(', ')}`,
        );
      }
      evalTypeFilter = evalType as EvalTypeENUM;
    }

    const normalizedCursor = cursor || undefined;
    if (normalizedCursor !== undefined && !uuidValidate(normalizedCursor)) {
      throw new BadRequestException({
        code: 'INVALID_CURSOR',
        message: 'cursor must be a valid UUID',
      });
    }

    return this.service.findAll({
      tags: tags
        ? tags
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined,
      search: search || undefined,
      evalType: evalTypeFilter,
      enabledOnly: enabledOnly === 'true',
      // EVALSVC-BUG-015 / SEC-013: 400 on a non-integer limit instead of letting
      // NaN reach the service clamp and TypeORM `.take(NaN)` (500 / dropped LIMIT).
      limit: parseLimitParam(limit),
      cursor: normalizedCursor,
    });
  }

  // IDs are UUID v7 (time-ordered). ParseUUIDPipe() with no version option
  // accepts any RFC-4122 version including v7 — do NOT add { version: '4' }.
  @Get(':id')
  @ApiOperation({ summary: 'Get one test case by id' })
  @ApiOkResponse({ type: TestCaseDTO })
  findById(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.service.findById(id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a test case' })
  @ApiOkResponse({ type: TestCaseDTO })
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateTestCaseDTO,
    @Headers('x-kf-user-id') rawUserId: string | undefined,
  ) {
    return this.service.update(id, dto, userIdPipe.transform(rawUserId));
  }

  @Post(':id/clone')
  @ApiOperation({ summary: 'Deep-clone a test case under a new name' })
  @ApiOkResponse({ type: TestCaseDTO })
  clone(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: CloneTestCaseDTO,
    @Headers('x-kf-user-id') rawUserId: string | undefined,
  ) {
    return this.service.clone(id, dto.name, userIdPipe.transform(rawUserId));
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a test case' })
  delete(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.service.delete(id);
  }

  @Post(':id/webhook-token/rotate')
  @ApiOperation({ summary: 'Generate or rotate a test case webhook token' })
  rotateWebhookToken(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('x-kf-user-id') rawUserId: string | undefined,
  ) {
    return this.service.rotateWebhookToken(id, userIdPipe.transform(rawUserId));
  }

  @Delete(':id/webhook-token')
  @HttpCode(204)
  @ApiOperation({ summary: 'Revoke a test case webhook token' })
  revokeWebhookToken(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('x-kf-user-id') rawUserId: string | undefined,
  ) {
    return this.service.revokeWebhookToken(id, userIdPipe.transform(rawUserId));
  }
}
