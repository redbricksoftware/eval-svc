import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FakeModel } from '@nestjs/ai/testing';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-sdk/types';
import * as http from 'node:http';
import request from 'supertest';
import { AppModule } from '../src/app.module.js';
import { JudgeModelFactory } from '../src/judge/judge-model.factory.js';
import { evalDataSource } from '../src/data-source.js';
import { INTERNAL_AUTH_HEADER } from './authHeader.js';
import { resetTestDb } from './bootstrap-test-app.js';
import { isEvalTestDbName } from './e2e-setup.js';

if (!isEvalTestDbName(process.env.DB_NAME)) {
  throw new Error(
    `[ai.e2e-spec] DB_NAME must be 'kineticflux_eval_test' (got '${process.env.DB_NAME ?? '<unset>'}').`,
  );
}

function extractSseText(body: string): string {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data: {'))
    .map(
      (line) => JSON.parse(line.slice(6)) as { type?: string; delta?: string },
    )
    .filter((ev) => ev.type === 'text-delta' && typeof ev.delta === 'string')
    .map((ev) => ev.delta)
    .join('');
}

describe('Eval Copilot /ai/* (e2e)', () => {
  let app: INestApplication;
  let fakeModel: FakeModel;

  beforeAll(async () => {
    await resetTestDb();
    fakeModel = new FakeModel([]);
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(JudgeModelFactory)
      .useValue({
        build: () => fakeModel,
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    if (evalDataSource.isInitialized) await evalDataSource.destroy();
  });

  it('401s without Authorization header', async () => {
    await request(app.getHttpServer() as http.Server)
      .get('/ai/status')
      .expect(401);
  });

  it('GET /ai/status returns non-sensitive metadata', async () => {
    const res = await request(app.getHttpServer() as http.Server)
      .get('/ai/status')
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .expect(200);

    const body = res.body as {
      enabled: boolean;
      provider: string;
      model: string;
    };
    expect(typeof body.enabled).toBe('boolean');
    expect(typeof body.provider).toBe('string');
    expect(typeof body.model).toBe('string');
    expect(body).not.toHaveProperty('anthropicApiKey');
    expect(body).not.toHaveProperty('openaiApiKey');
    expect(body).not.toHaveProperty('geminiApiKey');
  });

  it('POST /ai/chat streams UI messages and executes read-only eval_get_catalog under InternalGuard', async () => {
    // Configure an Anthropic key via /settings (encrypted in Postgres) so chat is enabled.
    await request(app.getHttpServer() as http.Server)
      .patch('/settings')
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({
        judgeModelProvider: EvalProviderENUM.ANTHROPIC,
        judgeModelId: 'claude-sonnet-4',
        anthropicApiKey: 'sk-ant-e2e-eval',
      })
      .expect(200);

    fakeModel.reply(
      { toolCalls: [{ name: 'eval_get_catalog', input: {} }] },
      'Catalog retrieved successfully.',
    );

    const res = await request(app.getHttpServer() as http.Server)
      .post('/ai/chat')
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ messages: [{ role: 'user', content: 'List the model catalog' }] })
      .expect(200);

    expect(res.headers['x-vercel-ai-ui-message-stream']).toBeDefined();
    expect(extractSseText(res.text)).toContain(
      'Catalog retrieved successfully.',
    );
    expect(fakeModel.calls[1]?.toolResults[0]?.toolName).toBe(
      'eval_get_catalog',
    );
  });
});
