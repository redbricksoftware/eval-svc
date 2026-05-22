import { initTracing } from './tracing';
initTracing('kf-eval-svc');

import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { InternalGuard } from './guards/internal.guard';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );
  app.useGlobalGuards(new InternalGuard());

  const swagger = new DocumentBuilder()
    .setTitle('eval-svc')
    .setDescription('LLM mapping accuracy evaluation service')
    .setVersion('0.1.0')
    .build();
  SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, swagger));

  await app.listen(process.env.PORT ? Number(process.env.PORT) : 3002);
}
void bootstrap();
