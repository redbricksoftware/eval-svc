import type { INestApplication, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { KFLogger, type KFLoggerOptions } from '@kineticflux/logger';

/**
 * Creates the Nest application with the redacting logger of the other
 * services. Nest's own logger prints an unhandled error with everything
 * attached to it: of a failed query the parameters and Postgres's `detail`,
 * which hold the values of the row.
 *
 * `logger` is for tests, which read what is written.
 */
export async function createApp(
  module: Type,
  logger: Pick<KFLoggerOptions, 'destination'> = {},
): Promise<INestApplication> {
  // Buffered, so the lines written while the modules start go through it too.
  const app = await NestFactory.create(module, { bufferLogs: true });
  app.useLogger(new KFLogger({ service: 'eval-svc', ...logger }));
  return app;
}
