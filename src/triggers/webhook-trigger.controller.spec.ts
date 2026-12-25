import { ConflictException, UnauthorizedException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { EvalRunKindENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { WebhookTriggerController } from './webhook-trigger.controller.js';

function sha256(val: string): string {
  return createHash('sha256').update(val, 'utf8').digest('hex');
}

describe('WebhookTriggerController', () => {
  const secret = 'eval_wh_test_secret_123456';
  const tcId = '01900000-0000-7000-8000-000000000001';

  function makeController(entity: Record<string, unknown> | null) {
    const testCasesService = {
      findEntityForWebhook: jest.fn().mockResolvedValue(entity),
    };
    const runsService = {
      createForTestCase: jest.fn().mockResolvedValue({ runId: 'run-wh-1' }),
    };
    const controller = new WebhookTriggerController(
      testCasesService as never,
      runsService as never,
    );
    return { controller, runsService };
  }

  it('triggers a WEBHOOK run with X-Eval-Webhook-Token', async () => {
    const { controller, runsService } = makeController({
      id: tcId,
      enabled: true,
      webhookEnabled: true,
      webhookTokenHash: sha256(secret),
    });

    const result = await controller.trigger(tcId, secret, undefined, {
      triggeredBy: 'github-actions',
    });
    expect(result).toEqual({
      runId: 'run-wh-1',
      testCaseId: tcId,
      kind: EvalRunKindENUM.WEBHOOK,
    });
    expect(runsService.createForTestCase).toHaveBeenCalledWith(
      tcId,
      'webhook:github-actions',
      EvalRunKindENUM.WEBHOOK,
    );
  });

  it('triggers a WEBHOOK run with Authorization Bearer token', async () => {
    const { controller, runsService } = makeController({
      id: tcId,
      enabled: true,
      webhookEnabled: true,
      webhookTokenHash: sha256(secret),
    });

    await controller.trigger(tcId, undefined, `Bearer ${secret}`, undefined);
    expect(runsService.createForTestCase).toHaveBeenCalledWith(
      tcId,
      'webhook',
      EvalRunKindENUM.WEBHOOK,
    );
  });

  it('rejects missing token, wrong token, or disabled webhook with 401', async () => {
    const { controller } = makeController({
      id: tcId,
      enabled: true,
      webhookEnabled: true,
      webhookTokenHash: sha256(secret),
    });
    await expect(
      controller.trigger(tcId, undefined, undefined, undefined),
    ).rejects.toThrow(UnauthorizedException);
    await expect(
      controller.trigger(tcId, 'wrong-token', undefined, undefined),
    ).rejects.toThrow(UnauthorizedException);

    const disabled = makeController({
      id: tcId,
      enabled: true,
      webhookEnabled: false,
      webhookTokenHash: sha256(secret),
    });
    await expect(
      disabled.controller.trigger(tcId, secret, undefined, undefined),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('returns 409 Conflict when test case is disabled', async () => {
    const { controller } = makeController({
      id: tcId,
      enabled: false,
      webhookEnabled: true,
      webhookTokenHash: sha256(secret),
    });
    await expect(
      controller.trigger(tcId, secret, undefined, undefined),
    ).rejects.toThrow(ConflictException);
  });
});
