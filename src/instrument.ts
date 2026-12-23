/**
 * OpenTelemetry bootstrap, loaded with `node --import ./dist/instrument.js`
 * (package.json, the start scripts), as in svc and token-svc.
 *
 * Under native ESM every import of main.ts is evaluated before its first
 * statement, so a call to initTracing() there came after Nest, express and
 * ioredis had loaded, too late to patch them: their spans were missing. With
 * `--import` this module runs before main.ts and its imports are read.
 *
 * Does nothing unless OTEL_ENABLED is 'true'.
 */
import { initTracing } from './tracing.js';

initTracing('kf-eval-svc');
