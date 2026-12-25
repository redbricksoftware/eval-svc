import type { INestApplication, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { EvalLogger, type EvalLoggerOptions } from './shared/eval-logger.js';

const DEFAULT_BODY_LIMIT = '512kb';
const ATTACHMENT_JSON_BODY_LIMIT = '15mb';

/**
 * Registers Express body parsers with a raised JSON limit scoped strictly to
 * `POST /attachments`, keeping the global JSON and urlencoded limits tight.
 */
export function applyBodyParsers(app: INestApplication): void {
  const attachmentJsonParser = express.json({
    limit: ATTACHMENT_JSON_BODY_LIMIT,
  });
  const defaultJsonParser = express.json({ limit: DEFAULT_BODY_LIMIT });
  const defaultUrlEncodedParser = express.urlencoded({
    extended: true,
    limit: DEFAULT_BODY_LIMIT,
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    const isAttachmentUpload =
      req.method === 'POST' &&
      (req.path === '/attachments' || req.path === '/attachments/');
    if (isAttachmentUpload) {
      attachmentJsonParser(req, res, next);
      return;
    }
    defaultJsonParser(req, res, next);
  });
  app.use(defaultUrlEncodedParser);
}

/**
 * Creates the Nest application with the redacting structured logger. Nest's own
 * logger prints an unhandled error with everything attached to it: of a failed
 * query the parameters and Postgres's `detail`, which hold the values of the row.
 *
 * `logger` is for tests, which read what is written.
 */
export async function createApp(
  module: Type,
  logger: Pick<EvalLoggerOptions, 'destination'> = {},
): Promise<INestApplication> {
  // Buffered, so the lines written while the modules start go through it too.
  // Disable Nest's built-in bodyParser so our route-scoped parser owns JSON limits.
  const app = await NestFactory.create(module, {
    bufferLogs: true,
    bodyParser: false,
  });
  app.useLogger(new EvalLogger({ service: 'eval-svc', ...logger }));
  applyBodyParsers(app);
  return app;
}
