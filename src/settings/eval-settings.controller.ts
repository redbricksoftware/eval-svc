import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import {
  EvalSettingsDTO,
  TestProviderKeyDTO,
  TestProviderKeyResultDTO,
  UpdateEvalSettingsDTO,
} from '../dto/eval-settings.dto.js';
import { InternalGuard } from '../guards/internal.guard.js';
import { EvalSettingsService } from './eval-settings.service.js';

@ApiTags('Eval Settings')
@UseGuards(InternalGuard)
@Controller('settings')
export class EvalSettingsController {
  constructor(private readonly settings: EvalSettingsService) {}

  @Get()
  @ApiOperation({ summary: 'Read the singleton eval settings row' })
  @ApiOkResponse({ type: EvalSettingsDTO })
  async getSettings(): Promise<EvalSettingsDTO> {
    return this.settings.getDTO();
  }

  @Patch()
  @ApiOperation({ summary: 'Partial-update eval settings' })
  @ApiOkResponse({ type: EvalSettingsDTO })
  async updateSettings(
    @Body() body: UpdateEvalSettingsDTO,
  ): Promise<EvalSettingsDTO> {
    return this.settings.update(body);
  }

  @Post('test-provider')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Validate a provider API key or Ollama connection',
  })
  @ApiOkResponse({ type: TestProviderKeyResultDTO })
  async testProvider(
    @Body() body: TestProviderKeyDTO,
  ): Promise<TestProviderKeyResultDTO> {
    return this.settings.testProvider(body);
  }
}
