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
import { EvalTypeENUM } from '@kineticflux/shared-dto/enums/eval-type.enum';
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
} from '@kineticflux/shared-dto/eval/test-case.dto';
import { TestCasesService } from './test-cases.service.js';

@ApiTags('test-cases')
@ApiHeader({
  name: 'x-user-id',
  description: 'User ID forwarded by svc proxy from JWT',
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
    @Headers('x-user-id') userId: string | undefined,
  ) {
    return this.service.create(dto, userId ?? null);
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
      limit: limit ? Number(limit) : undefined,
      cursor: cursor || undefined,
    });
  }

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
    @Headers('x-user-id') userId: string | undefined,
  ) {
    return this.service.update(id, dto, userId ?? null);
  }

  @Post(':id/clone')
  @ApiOperation({ summary: 'Deep-clone a test case under a new name' })
  @ApiOkResponse({ type: TestCaseDTO })
  clone(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: CloneTestCaseDTO,
    @Headers('x-user-id') userId: string | undefined,
  ) {
    return this.service.clone(id, dto.name, userId ?? null);
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a test case' })
  delete(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.service.delete(id);
  }
}
