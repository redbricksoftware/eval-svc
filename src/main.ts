// reflect-metadata MUST be the first import under ESM: the module graph is
// evaluated in dependency order, so any decorated class imported before this
// would lose its design:* metadata. (initTracing pulls OpenTelemetry, which
// touches decorated providers.)
import 'reflect-metadata';
import { initTracing } from './tracing.js';
initTracing('kf-eval-svc');

import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module.js';
import { InternalGuard } from './guards/internal.guard.js';
import { assertEvalEncryptionKey } from './settings/crypto/eval-key-crypto.js';

async function bootstrap() {
  // Fail fast if the at-rest encryption key is missing/malformed, before we
  // accept any traffic that could read or write provider API keys.
  assertEvalEncryptionKey();

  const app = await NestFactory.create(AppModule);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );
  app.useGlobalGuards(new InternalGuard());

  // Swagger exposes the full API surface with no auth at /docs. Only mount it
  // outside production so it can never be reached on the prod service.
  if (process.env.NODE_ENV !== 'production') {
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
}
void bootstrap();
