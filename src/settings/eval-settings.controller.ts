import { Body, Controller, Get, Patch, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import {
  EvalSettingsDTO,
  UpdateEvalSettingsDTO,
} from '@redbricksoftware/eval-svc-shared-dto/eval/eval-settings.dto';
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
}
