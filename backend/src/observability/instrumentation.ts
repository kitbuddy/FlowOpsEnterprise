import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { ExpressInstrumentation } from "@opentelemetry/instrumentation-express";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { IORedisInstrumentation } from "@opentelemetry/instrumentation-ioredis";
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg";
import { NodeSDK } from "@opentelemetry/sdk-node";

const endpoint = (process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://jaeger:4318")
  .replace(/\/+$/, "");

export const telemetrySdk = new NodeSDK({
  serviceName: process.env.OTEL_SERVICE_NAME ?? "flowops-api",
  traceExporter: new OTLPTraceExporter({
    url: `${endpoint}/v1/traces`
  }),
  instrumentations: [
    new HttpInstrumentation(),
    new ExpressInstrumentation(),
    new PgInstrumentation(),
    new IORedisInstrumentation()
  ]
});

telemetrySdk.start();

export async function shutdownTelemetry(): Promise<void> {
  await telemetrySdk.shutdown();
}
