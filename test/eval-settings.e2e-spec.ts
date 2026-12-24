import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import * as http from 'node:http';
import { bootstrapTestApp } from './bootstrap-test-app.js';
import { evalDataSource } from '../src/data-source.js';
import { isEvalTestDbName } from './e2e-setup.js';
import { INTERNAL_AUTH_HEADER } from './authHeader.js';
import { EvalProviderENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-provider.enum';

/**
 * EVALSVC-TEST-005 — GET/PATCH /settings, the surface that manages encrypted
 * provider API keys, had zero HTTP-level test coverage. Covers: the
 * controller-level @UseGuards(InternalGuard) auth boundary, whitelist/
 * forbidNonWhitelisted stripping of unexpected PATCH fields, and the wire-level
 * guarantee that responses expose only hasXKey booleans — never ciphertext or
 * plaintext key material.
 */

// Guard against running against the wrong DB. evalDataSource resolves DB_NAME
// at import time, so process.env assignments inside beforeAll are too late.
if (!isEvalTestDbName(process.env.DB_NAME)) {
  throw new Error(
    `[eval-settings.e2e-spec] DB_NAME must be 'kineticflux_eval_test' (optionally '_w<N>' suffixed per Jest worker) (got '${process.env.DB_NAME ?? '<unset>'}'). Run via 'npm run test:e2e' or set the env var explicitly.`,
  );
}

/**
 * No iv:tag:ct ciphertext envelope (eval-key-crypto.ts's wire format) anywhere
 * in the response body. Each real segment (base64 IV/tag/ciphertext) is at
 * least 12 characters — the floor is set well above a 2-digit ISO timestamp
 * component (e.g. "20:50:26" in `updatedAt`) so the check doesn't false-positive
 * on an ordinary date string.
 */
function containsNoCiphertextShape(body: unknown): boolean {
  const json = JSON.stringify(body);
  return !/[A-Za-z0-9+/=]{12,}:[A-Za-z0-9+/=]{12,}:[A-Za-z0-9+/=]{12,}/.test(
    json,
  );
}

describe('GET/PATCH /settings (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await bootstrapTestApp();
  });

  afterAll(async () => {
    await app.close();
    if (evalDataSource.isInitialized) await evalDataSource.destroy();
  });

  it('401s with no Authorization header (controller-level InternalGuard)', async () => {
    await request(app.getHttpServer() as http.Server)
      .get('/settings')
      .expect(401);
  });

  it('GET returns hasXKey booleans, never ciphertext or plaintext key material', async () => {
    const res = await request(app.getHttpServer() as http.Server)
      .get('/settings')
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .expect(200);

    const body = res.body as {
      judgeModelProvider: string;
      judgeModelId: string;
      ollamaBaseUrl: string | null;
      hasAnthropicKey: boolean;
      hasOpenaiKey: boolean;
      hasGeminiKey: boolean;
      updatedAt: string;
    };
    expect(typeof body.judgeModelProvider).toBe('string');
    expect(typeof body.judgeModelId).toBe('string');
    expect(typeof body.hasAnthropicKey).toBe('boolean');
    expect(typeof body.hasOpenaiKey).toBe('boolean');
    expect(typeof body.hasGeminiKey).toBe('boolean');
    expect(typeof body.updatedAt).toBe('string');
    expect(body).not.toHaveProperty('anthropicApiKey');
    expect(body).not.toHaveProperty('openaiApiKey');
    expect(body).not.toHaveProperty('geminiApiKey');
    expect(containsNoCiphertextShape(body)).toBe(true);
  });

  it('PATCH sets judgeModelId and an API key; GET afterward reflects both', async () => {
    const patchRes = await request(app.getHttpServer() as http.Server)
      .patch('/settings')
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({
        judgeModelId: 'claude-opus-5-6',
        anthropicApiKey: 'sk-ant-e2e-test-key',
      })
      .expect(200);

    const patchBody = patchRes.body as {
      judgeModelId: string;
      hasAnthropicKey: boolean;
    };
    expect(patchBody.judgeModelId).toBe('claude-opus-5-6');
    expect(patchBody.hasAnthropicKey).toBe(true);
    // The PATCH response itself must never echo the key or its ciphertext.
    expect(patchRes.body).not.toHaveProperty('anthropicApiKey');
    expect(containsNoCiphertextShape(patchRes.body)).toBe(true);

    const getRes = await request(app.getHttpServer() as http.Server)
      .get('/settings')
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .expect(200);
    const getBody = getRes.body as {
      judgeModelId: string;
      hasAnthropicKey: boolean;
    };
    expect(getBody.judgeModelId).toBe('claude-opus-5-6');
    expect(getBody.hasAnthropicKey).toBe(true);
  });

  it('PATCH with anthropicApiKey: null clears the key (hasAnthropicKey flips to false)', async () => {
    // Set it first so the clear has something to clear.
    await request(app.getHttpServer() as http.Server)
      .patch('/settings')
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ anthropicApiKey: 'sk-ant-to-be-cleared' })
      .expect(200);

    const res = await request(app.getHttpServer() as http.Server)
      .patch('/settings')
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ anthropicApiKey: null })
      .expect(200);

    expect((res.body as { hasAnthropicKey: boolean }).hasAnthropicKey).toBe(
      false,
    );
  });

  it('PATCH leaves fields absent from the body unchanged (partial update)', async () => {
    await request(app.getHttpServer() as http.Server)
      .patch('/settings')
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ judgeModelProvider: EvalProviderENUM.GEMINI })
      .expect(200);

    const res = await request(app.getHttpServer() as http.Server)
      .patch('/settings')
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ judgeModelId: 'gemini-3-pro' }) // provider omitted
      .expect(200);

    const body = res.body as {
      judgeModelProvider: string;
      judgeModelId: string;
    };
    // The provider set in the prior PATCH must survive this one, which never
    // mentioned it.
    expect(body.judgeModelProvider).toBe(EvalProviderENUM.GEMINI);
    expect(body.judgeModelId).toBe('gemini-3-pro');
  });

  it('PATCH 400s on an unexpected field (forbidNonWhitelisted)', async () => {
    await request(app.getHttpServer() as http.Server)
      .patch('/settings')
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ notARealField: 'x' })
      .expect(400);
  });

  it('PATCH 400s on an ollamaBaseUrl with a disallowed protocol', async () => {
    // The DTO's @IsUrl({protocols:['http','https'], require_tld:false}) is
    // deliberately lenient on host/TLD shape (permits bare hosts like
    // http://ollama.internal), but the protocol allowlist is real validation
    // — an ftp:// URL must still 400.
    await request(app.getHttpServer() as http.Server)
      .patch('/settings')
      .set('Authorization', INTERNAL_AUTH_HEADER)
      .send({ ollamaBaseUrl: 'ftp://example.com' })
      .expect(400);
  });
});
