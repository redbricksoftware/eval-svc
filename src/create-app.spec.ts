import {
  Body,
  Controller,
  Get,
  INestApplication,
  Module,
  Post,
} from '@nestjs/common';
import { Writable } from 'node:stream';
import type { App } from 'supertest/types.js';
import request from 'supertest';
import { QueryFailedError } from 'typeorm';
import { createApp } from './create-app.js';

/** A failed insert as TypeORM reports it: the values are in `parameters` and in Postgres's `detail`. */
function failedInsert(): QueryFailedError {
  return new QueryFailedError(
    'INSERT INTO "eval_settings"("id", "openaiApiKey") VALUES ($1, $2)',
    ['row-1', 'value-in-parameters'],
    Object.assign(
      new Error(
        'duplicate key value violates unique constraint "PK_eval_settings"',
      ),
      {
        severity: 'ERROR',
        code: '23505',
        constraint: 'PK_eval_settings',
        detail: 'Key (name)=(value-in-detail) already exists.',
      },
    ),
  );
}

@Controller()
class FailingController {
  @Get('fails')
  fails(): never {
    throw failedInsert();
  }

  @Post('attachments')
  uploadAttachment(@Body() body: { size?: number }): { ok: boolean } {
    return { ok: Boolean(body) };
  }

  @Post('other')
  other(@Body() body: { data?: string }): { len: number } {
    return { len: body?.data?.length ?? 0 };
  }
}

@Module({ controllers: [FailingController] })
class FailingModule {}

describe('createApp', () => {
  let app: INestApplication;
  let written: string;

  beforeEach(async () => {
    written = '';
    app = await createApp(FailingModule, {
      destination: new Writable({
        write(chunk: Buffer, _encoding, done) {
          written += chunk.toString();
          done();
        },
      }),
    });
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('logs as JSON lines that name the service', () => {
    const lines = written.trim().split('\n');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ service: 'eval-svc' });
    }
  });

  it("Nest's own exception filter logs a failed query without its values", async () => {
    written = '';
    const res = await request(app.getHttpServer() as App).get('/fails');

    expect(res.status).toBe(500);
    expect(res.text).not.toContain('eval_settings');
    // It is logged, and enough of it to find the cause.
    expect(written).toContain('PK_eval_settings');
    expect(written).not.toContain('value-in-parameters');
    expect(written).not.toContain('value-in-detail');
  });

  it('scopes raised 15mb JSON body limit strictly to POST /attachments', async () => {
    const payload = { dataBase64: 'a'.repeat(700_000) };

    const attRes = await request(app.getHttpServer() as App)
      .post('/attachments')
      .send(payload);
    expect(attRes.status).toBe(201);

    const otherRes = await request(app.getHttpServer() as App)
      .post('/other')
      .send(payload);
    expect(otherRes.status).toBe(413);
  });
});
