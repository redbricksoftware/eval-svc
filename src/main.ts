// reflect-metadata MUST be the first import under ESM: the module graph is
// evaluated in dependency order, so any decorated class imported before this
// would lose its design:* metadata.
import 'reflect-metadata';
// Tracing is started by instrument.ts, loaded with `node --import`, not here:
// by the first statement of this file its imports have loaded already.

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { AppModule } from './app.module.js';
import { assertEvalEncryptionKey } from './settings/crypto/eval-key-crypto.js';
import {
  assertEvalInternalToken,
  isDeployedEnv,
} from './config/assert-internal-token.js';
import { createApp } from './create-app.js';
import { installProcessGuards } from './process-guards.js';
import {
  StartupReconciler,
  setDeferStartupReconciler,
} from './reconciler/startup-reconciler.service.js';

/**
 * Apply security response headers via helmet. eval-svc is JSON-only behind the
 * svc proxy, so the global policy keeps a strict CSP; Swagger UI at /docs (dev
 * only) needs inline scripts, so a relaxed CSP is scoped to that path first.
 * Mirrors svc/src/main.ts. Exported so e2e tests can exercise the same wiring
 * the bootstrap uses (the test harness builds the app without running main()).
 */
export function applySecurityMiddleware(app: INestApplication): void {
  app.use(
    '/docs',
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
          frameAncestors: ["'none'"],
          objectSrc: ["'none'"],
        },
      },
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  // eval-svc-01-F2: in Express, BOTH the /docs-scoped relaxed helmet above AND
  // this global strict helmet run for a /docs request, in registration order —
  // and helmet sets the CSP header via res.setHeader (last writer wins). Since
  // the global one is registered second, it previously clobbered the relaxed
  // /docs policy and blocked Swagger UI's inline scripts (dev-only, but the
  // exact opposite of the comment's claim). Skip the global strict helmet for
  // /docs so the relaxed policy actually wins for that path.
  const strictHelmet = helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  });
  app.use((req: Request, res: Response, next: NextFunction) => {
    // The /docs-scoped relaxed CSP already ran for this request; don't override
    // it. `req.path` is the path without the query string.
    if (req.path === '/docs' || req.path.startsWith('/docs/')) {
      next();
      return;
    }
    strictHelmet(req, res, next);
  });
}

async function bootstrap() {
  // Fail fast if the at-rest encryption key is missing/malformed, before we
  // accept any traffic that could read or write provider API keys.
  assertEvalEncryptionKey();
  // XC-jwt-cors-cookies-F6: fail fast in a deployed env when the internal token
  // is missing, so a misconfig surfaces at boot instead of as a silent
  // 401-everything outage on first svc-proxied traffic.
  assertEvalInternalToken();

  // Defer StartupReconciler until after app.listen() binds the port so a second
  // instance failing with EADDRINUSE never marks a live replica's RUNNING cells
  // as WORKER_LOST.
  setDeferStartupReconciler(true);
  const app = await createApp(AppModule);
  applySecurityMiddleware(app);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );
  // EVALSVC-ARCH-003: InternalGuard is now registered as an APP_GUARD
  // provider in AppModule itself (src/app.module.ts), not applied here via
  // useGlobalGuards() — every composition of AppModule (this bootstrap AND
  // every e2e test harness) now inherits it by construction.

  // H1: enable Nest lifecycle hooks so SIGTERM/SIGINT trigger onModuleDestroy /
  // onApplicationShutdown. Without this, @nestjs/bullmq's BullExplorer never
  // closes its workers, every provider's OnModuleDestroy is skipped, and each
  // pod roll leaks MCP sessions, SSE subscribers, and BullMQ/Redis connections
  // (and mid-flight jobs aren't drained). Must be set before listen().
  app.enableShutdownHooks();

  // Swagger exposes the full API surface with no auth at /docs (it serves via
  // express middleware the global InternalGuard does NOT cover). Mount it only
  // in a NON-deployed env. EVALSVC-SEC-004: the prior `!== 'production'` gate
  // exposed the entire contract unauthenticated under NODE_ENV=staging, which
  // assert-internal-token treats as a first-class deployed env — so staging is
  // now excluded too.
  if (!isDeployedEnv()) {
    const swagger = new DocumentBuilder()
      .setTitle('eval-svc')
      .setDescription('LLM mapping accuracy evaluation service')
      .setVersion('0.1.0')
      .build();
    SwaggerModule.setup(
      'docs',
      app,
      SwaggerModule.createDocument(app, swagger),
    );
  }

  await app.listen(process.env.PORT ? Number(process.env.PORT) : 3002);
  await app.get(StartupReconciler).start();
}

// Guard: do NOT auto-bootstrap when imported by the test harness.
// The e2e test imports `applySecurityMiddleware` from this file; without this
// guard, `void bootstrap()` would fire as a module side-effect, creating a
// second NestJS app that races the test's own `beforeAll` DB teardown and
// causes `relation "eval_settings" does not exist` failures.
if (process.env.NODE_ENV !== 'test') {
  installProcessGuards();
  void bootstrap();
}
