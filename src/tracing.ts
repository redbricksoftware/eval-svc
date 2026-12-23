import { register } from 'node:module';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { SEMRESATTRS_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { OTLP_TIMEOUT_MS, createOtelShutdownHandler } from './otel-shutdown.js';

export function initTracing(serviceName: string): void {
  if (process.env.OTEL_ENABLED !== 'true') return;

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [SEMRESATTRS_SERVICE_NAME]: serviceName,
    }),
    traceExporter: new OTLPTraceExporter({
      url: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://localhost:4317',
      timeoutMillis: OTLP_TIMEOUT_MS,
    }),
    instrumentations: [getNodeAutoInstrumentations()],
  });

  // Without this hook OTEL cannot patch what an ES module imports: express and
  // Redis had no spans, and nothing said so. Only for the packages named: the
  // hook rewrites a module, and loses a name that a package exports by two
  // paths, as shared-dto does (seen in svc, which then did not start).
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url, {
    data: { include: [/\/node_modules\/(@nestjs\/core|express|ioredis)\//] },
  });
  sdk.start();

  // Deduped, quiet flush on shutdown (see otel-shutdown.ts). Do NOT process.exit —
  // Nest's shutdown hooks own termination; this only flushes the span batch.
  const handler = createOtelShutdownHandler(() => sdk.shutdown());
  process.once('SIGTERM', handler);
  process.once('SIGINT', handler);
}
