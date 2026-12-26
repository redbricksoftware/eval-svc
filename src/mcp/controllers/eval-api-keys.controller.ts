import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  IsArray,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { InternalGuard } from '../../guards/internal.guard.js';
import {
  EVAL_MCP_ROLES,
  EVAL_MCP_SCOPES,
  type EvalMcpRole,
} from '../mcp-auth.types.js';
import {
  EvalApiKeyService,
  type EvalApiKeyMetadata,
  type IssuedEvalApiKey,
} from '../services/eval-api-key.service.js';

export class CreateEvalApiKeyDTO {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name!: string;

  @IsIn(EVAL_MCP_ROLES)
  role!: EvalMcpRole;

  @IsOptional()
  @IsArray()
  @IsIn(EVAL_MCP_SCOPES, { each: true })
  scopes?: string[];
}

@ApiTags('api-keys')
@Controller('api-keys')
@UseGuards(InternalGuard)
export class EvalApiKeysController {
  constructor(private readonly apiKeys: EvalApiKeyService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'List MCP API key metadata (never secrets)' })
  list(): Promise<EvalApiKeyMetadata[]> {
    return this.apiKeys.list();
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Issue a standalone RBAC MCP API key (plaintext returned once)',
  })
  create(@Body() dto: CreateEvalApiKeyDTO): Promise<IssuedEvalApiKey> {
    return this.apiKeys.issue({
      name: dto.name,
      role: dto.role,
      scopes: dto.scopes,
    });
  }

  @Delete(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Idempotently revoke an MCP API key' })
  revoke(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<EvalApiKeyMetadata> {
    return this.apiKeys.revoke(id);
  }
}
