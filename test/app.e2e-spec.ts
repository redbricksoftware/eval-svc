import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import * as http from 'node:http';
import { AppModule } from './../src/app.module.js';
import { applySecurityMiddleware } from './../src/main.js';
import { evalDataSource } from './../src/data-source.js';
import { INTERNAL_AUTH_HEADER } from './authHeader.js';

describe('AppModule (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DB_NAME = 'kineticflux_eval_test';
    process.env.DB_PASSWORD = process.env.DB_PASSWORD ?? 'mysecretpassword';

    // Build the schema before AppModule boots — StartupSettingsSeeder queries
    // eval_settings on bootstrap. This spec runs first (alphabetical) so it must
    // set up its own schema rather than rely on a sibling spec having run.
    const dbName = (evalDataSource.options as { database?: string }).database;
    if (dbName !== 'kineticflux_eval_test') {
      throw new Error(
        `Refusing to run app e2e against database "${dbName}". Expected ` +
          `"kineticflux_eval_test" (set NODE_ENV=test before jest imports data-source.ts).`,
      );
    }
    if (!evalDataSource.isInitialized) await evalDataSource.initialize();
    await evalDataSource.dropDatabase();
    await evalDataSource.runMigrations();
    await evalDataSource.destroy();

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    applySecurityMiddleware(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('/health (GET) returns service name', () => {
    return request(app.getHttpServer() as http.Server)
      .get('/health')
      .expect(200)
      .expect((res) => {
        const body = res.body as { service: string };
        if (body.service !== 'eval-svc') {
          throw new Error(`Expected service 'eval-svc', got '${body.service}'`);
        }
      });
  });

  it('sets security headers via helmet (G18)', () => {
    return request(app.getHttpServer() as http.Server)
      .get('/health')
      .expect(200)
      .expect('x-content-type-options', 'nosniff')
      .expect((res) => {
        // helmet removes the framework fingerprint and sets a strict CSP.
        if (res.headers['x-powered-by']) {
          throw new Error('x-powered-by should be stripped by helmet');
        }
        if (!res.headers['content-security-policy']) {
          throw new Error('content-security-policy header missing');
        }
      });
  });

  it('serves a STRICT script-src CSP on non-/docs routes (no unsafe-inline)', () => {
    return request(app.getHttpServer() as http.Server)
      .get('/health')
      .expect(200)
      .expect((res) => {
        const csp = String(res.headers['content-security-policy'] ?? '');
        // The strict global policy: script-src 'self' WITHOUT 'unsafe-inline'.
        const scriptSrc =
          csp
            .split(';')
            .map((d) => d.trim())
            .find((d) => d.startsWith('script-src')) ?? '';
        if (scriptSrc.includes("'unsafe-inline'")) {
          throw new Error(
            `non-/docs route must use strict script-src, got: ${scriptSrc}`,
          );
        }
      });
  });

  it('serves the RELAXED /docs CSP that the global strict helmet no longer clobbers (eval-svc-01-F2)', () => {
    return (
      request(app.getHttpServer() as http.Server)
        .get('/docs')
        .set('Authorization', INTERNAL_AUTH_HEADER)
        // Swagger redirects /docs → /docs/ (301/302); we only care about the CSP
        // header, which the path-scoped relaxed helmet sets on the response.
        .expect((res) => {
          const csp = String(res.headers['content-security-policy'] ?? '');
          const scriptSrc =
            csp
              .split(';')
              .map((d) => d.trim())
              .find((d) => d.startsWith('script-src')) ?? '';
          // The relaxed /docs policy MUST allow inline scripts for Swagger UI —
          // before the fix the global strict helmet overrode it to 'self' only.
          if (!scriptSrc.includes("'unsafe-inline'")) {
            throw new Error(
              `/docs must use the relaxed script-src with 'unsafe-inline', got: ${scriptSrc}`,
            );
          }
        })
    );
  });

  describe('EVALSVC-ARCH-003/TEST-003 — InternalGuard enforced as an APP_GUARD', () => {
    it('401s a data route with no Authorization header', () => {
      return request(app.getHttpServer() as http.Server)
        .get('/test-cases')
        .expect(401);
    });

    it('200s the same route with the correct bearer token', () => {
      return request(app.getHttpServer() as http.Server)
        .get('/test-cases')
        .set('Authorization', INTERNAL_AUTH_HEADER)
        .expect(200);
    });

    it('/health, /healthz, /readyz stay open with no Authorization header', async () => {
      await request(app.getHttpServer() as http.Server)
        .get('/health')
        .expect(200);
      await request(app.getHttpServer() as http.Server)
        .get('/healthz')
        .expect(200);
      await request(app.getHttpServer() as http.Server)
        .get('/readyz')
        .expect(200);
    });
  });
});
