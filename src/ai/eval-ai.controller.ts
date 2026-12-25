import {
  Body,
  Controller,
  Get,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AiService } from '@nestjs/ai';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { convertToModelMessages, type ModelMessage, type UIMessage } from 'ai';
import type { Request, Response } from 'express';
import { apiKeyForProvider } from '../dto/eval-settings.dto.js';
import { JudgeModelFactory } from '../judge/judge-model.factory.js';
import { EvalSettingsService } from '../settings/eval-settings.service.js';
import { EVAL_COPILOT_TOOL_NAMES } from './ai.constants.js';

const EVAL_SYSTEM_PROMPT = [
  'You are the eval-svc Read-Only Assistant.',
  'Use the provided read-only tools to inspect test cases, evaluation runs, per-model cell verdicts/errors, and the model catalog.',
  'Never fabricate run results, token counts, or error codes.',
].join('\n');

function isUiMessageArray(messages: Array<Record<string, unknown>>): boolean {
  return messages.some((m) => Array.isArray(m.parts));
}

@ApiTags('ai')
@ApiBearerAuth()
@Controller('ai')
export class EvalAiController {
  constructor(
    private readonly ai: AiService,
    private readonly settings: EvalSettingsService,
    private readonly modelFactory: JudgeModelFactory,
  ) {}

  @Get('status')
  @ApiOperation({
    summary:
      'Return non-sensitive Eval Copilot availability and model metadata.',
  })
  async status() {
    const resolved = await this.settings.getResolved();
    const apiKey = apiKeyForProvider(resolved, resolved.judgeModelProvider);
    const enabled =
      resolved.judgeModelProvider === EvalProviderENUM.OLLAMA
        ? Boolean(resolved.ollamaBaseUrl)
        : Boolean(apiKey);
    return {
      enabled,
      provider: resolved.judgeModelProvider,
      model: resolved.judgeModelId,
    };
  }

  @Post('chat')
  @ApiOperation({
    summary:
      'Stream a read-only Eval Copilot chat using EvalSettings encrypted keys.',
  })
  async chat(
    @Body() body: { messages?: Array<Record<string, unknown>> },
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const resolved = await this.settings.getResolved();
    const apiKey =
      apiKeyForProvider(resolved, resolved.judgeModelProvider) ?? undefined;
    if (resolved.judgeModelProvider !== EvalProviderENUM.OLLAMA && !apiKey) {
      throw new ServiceUnavailableException(
        'No API key configured in EvalSettings for the selected judge/copilot provider.',
      );
    }

    const model = this.modelFactory.build({
      provider: resolved.judgeModelProvider,
      modelId: resolved.judgeModelId,
      apiKey,
      ollamaBaseUrl:
        resolved.judgeModelProvider === EvalProviderENUM.OLLAMA
          ? (resolved.ollamaBaseUrl ?? 'http://localhost:11434')
          : undefined,
    });

    const rawMessages = Array.isArray(body?.messages) ? body.messages : [];
    const messages = isUiMessageArray(rawMessages)
      ? await convertToModelMessages(rawMessages as unknown as UIMessage[])
      : (rawMessages as unknown as ModelMessage[]);

    const stream = this.ai.streamText({
      label: 'eval-copilot',
      model,
      instructions: EVAL_SYSTEM_PROMPT,
      messages,
      tools: [...EVAL_COPILOT_TOOL_NAMES],
      caller: { request: req, scopes: ['internal'] },
      maxSteps: 6,
      budget: { maxTokens: 32_000 },
    });

    await stream.pipeUIMessageStreamToResponse(res);
  }
}
