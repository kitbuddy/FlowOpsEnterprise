import {
  Context,
  context,
  propagation,
  Span,
  SpanStatusCode,
  trace
} from "@opentelemetry/api";
import { randomUUID } from "node:crypto";
import { NextFunction, Request, RequestHandler, Response } from "express";

const correlationIdKey = "correlation-id";
const correlationIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const tracer = trace.getTracer("flowops");

export interface TraceMetadata {
  correlationId: string | null;
  traceparent: string | null;
  tracestate: string | null;
}

export function correlationIdFromContext(activeContext = context.active()): string | undefined {
  return propagation.getBaggage(activeContext)?.getEntry(correlationIdKey)?.value;
}

export function withCorrelationId(activeContext: Context, correlationId: string): Context {
  const baggage = propagation.getBaggage(activeContext) ?? propagation.createBaggage();
  return propagation.setBaggage(
    activeContext,
    baggage.setEntry(correlationIdKey, { value: correlationId })
  );
}

export function captureTraceMetadata(activeContext = context.active()): TraceMetadata {
  const carrier: Record<string, string> = {};
  propagation.inject(activeContext, carrier);
  return {
    correlationId: correlationIdFromContext(activeContext) ?? null,
    traceparent: carrier.traceparent ?? null,
    tracestate: carrier.tracestate ?? null
  };
}

export function contextFromTraceMetadata(
  metadata: TraceMetadata,
  activeContext = context.active()
): Context {
  const carrier: Record<string, string> = {};
  if (metadata.traceparent) carrier.traceparent = metadata.traceparent;
  if (metadata.tracestate) carrier.tracestate = metadata.tracestate;
  let extracted = propagation.extract(activeContext, carrier);
  if (metadata.correlationId) {
    extracted = withCorrelationId(extracted, metadata.correlationId);
  }
  return extracted;
}

export function tracingMiddleware(): RequestHandler {
  return (request: Request, response: Response, next: NextFunction): void => {
    const header = request.header("x-correlation-id");
    const correlationId = header && correlationIdPattern.test(header) ? header : randomUUID();
    request.headers["x-correlation-id"] = correlationId;
    response.setHeader("X-Correlation-ID", correlationId);
    context.with(withCorrelationId(context.active(), correlationId), next);
  };
}

export function startKafkaProcessingSpan<T>(
  metadata: TraceMetadata,
  eventId: string | null,
  operation: (span: Span) => Promise<T>
): Promise<T> {
  const parentContext = contextFromTraceMetadata(metadata);
  return context.with(parentContext, () => tracer.startActiveSpan(
    "kafka.process_request_event",
    {
      attributes: {
        "messaging.system": "kafka",
        "messaging.operation": "process",
        ...(eventId ? { "messaging.message.id": eventId } : {})
      }
    },
    async (span) => {
      try {
        return await operation(span);
      } catch (error) {
        span.recordException(error instanceof Error ? error : new Error(String(error)));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    }
  ));
}

export function logWithTrace(
  level: "info" | "warn" | "error",
  message: string,
  fields: Record<string, unknown> = {}
): void {
  const spanContext = trace.getActiveSpan()?.spanContext();
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...fields,
    ...(correlationIdFromContext() ? { correlationId: correlationIdFromContext() } : {}),
    ...(spanContext ? { traceId: spanContext.traceId, spanId: spanContext.spanId } : {})
  };
  const output = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  output(JSON.stringify(entry));
}
