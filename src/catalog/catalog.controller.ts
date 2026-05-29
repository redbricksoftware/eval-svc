import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { CatalogService } from './catalog.service.js';

@ApiTags('catalog')
@Controller('catalog')
export class CatalogController {
  constructor(private readonly service: CatalogService) {}

  @Get('models')
  @ApiOperation({ summary: 'List available models grouped by provider' })
  getCatalog() {
    return this.service.getCatalog();
  }

  @Post('ollama/refresh')
  @HttpCode(204)
  @ApiOperation({ summary: 'Force-refresh the Ollama model cache' })
  refreshOllama() {
    return this.service.refreshOllamaCache();
  }
}
