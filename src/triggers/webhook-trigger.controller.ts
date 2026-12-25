import {
  Body,
  ConflictException,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { createHash, timingSafeEqual } from 'node:crypto';
import { EvalRunKindENUM } from '@redbricksoftware/eval-svc-sdk/types';
import {
  TriggerWebhookDTO,
  TriggerWebhookResponseDTO,
} from '../dto/test-case.dto.js';
import { RunsService } from '../runs/runs.service.js';
import { TestCasesService } from '../test-cases/test-cases.service.js';

function extractWebhookToken(
  webhookHeader: string | string[] | undefined,
  authHeader: string | string[] | undefined,
): string | null {
  const rawWebhook = Array.isArray(webhookHeader)
    ? webhookHeader[0]
    : webhookHeader;
  if (rawWebhook && rawWebhook.trim().length > 0) {
    return rawWebhook.trim();
  }
  const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (rawAuth && rawAuth.startsWith('Bearer ')) {
    const bearer = rawAuth.slice('Bearer '.length).trim();
    return bearer.length > 0 ? bearer : null;
  }
  return null;
}

function tokenMatchesHash(token: string, expectedHexHash: string): boolean {
  const provided = createHash('sha256').update(token, 'utf8').digest();
  const expected = Buffer.from(expectedHexHash, 'hex');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

@ApiTags('webhooks')
@Controller('webhooks')
export class WebhookTriggerController {
  constructor(
    private readonly testCasesService: TestCasesService,
    private readonly runsService: RunsService,
  ) {}

  @Post('test-cases/:id/trigger')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Trigger a test case run via webhook token' })
  @ApiOkResponse({ type: TriggerWebhookResponseDTO })
  async trigger(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Headers('x-eval-webhook-token')
    webhookHeader: string | string[] | undefined,
    @Headers('authorization') authHeader: string | string[] | undefined,
    @Body() body: TriggerWebhookDTO | undefined,
  ): Promise<TriggerWebhookResponseDTO> {
    const token = extractWebhookToken(webhookHeader, authHeader);
    if (!token) {
      throw new UnauthorizedException('Invalid webhook token');
    }

    const entity = await this.testCasesService.findEntityForWebhook(id);
    if (
      !entity ||
      !entity.webhookEnabled ||
      !entity.webhookTokenHash ||
      !tokenMatchesHash(token, entity.webhookTokenHash)
    ) {
      throw new UnauthorizedException('Invalid webhook token');
    }

    if (!entity.enabled) {
      throw new ConflictException('Test case is disabled');
    }

    const label = body?.triggeredBy?.trim();
    const triggeredBy = label ? `webhook:${label.slice(0, 100)}` : 'webhook';
    const { runId } = await this.runsService.createForTestCase(
      entity.id,
      triggeredBy,
      EvalRunKindENUM.WEBHOOK,
    );

    return {
      runId,
      testCaseId: entity.id,
      kind: EvalRunKindENUM.WEBHOOK,
    };
  }
}
