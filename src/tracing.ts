import { Logger } from '@nestjs/common';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { SEMRESATTRS_SERVICE_NAME } from '@opentelemetry/semantic-conventions';

const log = new Logger('Tracing');

export function initTracing(serviceName: string): void {
  if (process.env.OTEL_ENABLED !== 'true') return;

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [SEMRESATTRS_SERVICE_NAME]: serviceName,
    }),
    traceExporter: new OTLPTraceExporter({
      url: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://localhost:4317',
    }),
    instrumentations: [getNodeAutoInstrumentations()],
  });

  sdk.start();

  // eval-svc-05-F4: flush the BatchSpanProcessor's in-memory queue on a graceful
  // shutdown (pod roll). Without this, the final spans of in-flight work are
  // dropped on SIGTERM — the moment traces are most useful. Guard against a
  // double-shutdown if both signals fire.
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void sdk
      .shutdown()
      .catch((err: unknown) => log.error('OTEL SDK shutdown failed', err));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
