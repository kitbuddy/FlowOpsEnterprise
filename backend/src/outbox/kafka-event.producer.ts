import { context, propagation, SpanStatusCode, trace } from "@opentelemetry/api";
import { Kafka, Partitioners, Producer } from "kafkajs";
import { EventProducer, OutboxEvent } from "./outbox.types";
import { contextFromTraceMetadata, logWithTrace } from "../observability/tracing-context";

export class KafkaEventProducer implements EventProducer {
  private readonly producer: Producer;
  private connected = false;
  private readonly topic: string;

  constructor() {
    const brokers = (process.env.KAFKA_BROKERS ?? "kafka:9092")
      .split(",")
      .map((broker) => broker.trim())
      .filter(Boolean);
    if (brokers.length === 0) {
      throw new Error("KAFKA_BROKERS must contain at least one broker");
    }

    this.topic = process.env.KAFKA_REQUESTS_TOPIC ?? "flowops.request-events";
    const kafka = new Kafka({
      clientId: process.env.KAFKA_CLIENT_ID ?? "flowops-api",
      brokers,
      retry: {
        initialRetryTime: 300,
        retries: 8
      }
    });
    this.producer = kafka.producer({
      allowAutoTopicCreation: true,
      createPartitioner: Partitioners.LegacyPartitioner
    });
  }

  async connect(): Promise<void> {
    if (!this.connected) {
      await this.producer.connect();
      this.connected = true;
    }
  }

  async publish(event: OutboxEvent): Promise<void> {
    if (!this.connected) {
      throw new Error("Kafka producer is not connected");
    }

    const parentContext = contextFromTraceMetadata({
      correlationId: event.correlation_id,
      traceparent: event.traceparent,
      tracestate: event.tracestate
    });
    await context.with(parentContext, () => trace.getTracer("flowops")
      .startActiveSpan("kafka.publish_request_event", {
        attributes: {
          "messaging.system": "kafka",
          "messaging.operation": "publish",
          "messaging.destination.name": this.topic,
          "messaging.message.id": event.id,
          "flowops.request.id": event.request_id
        }
      }, async (span) => {
        try {
          const headers: Record<string, string> = {};
          propagation.inject(context.active(), headers);
          if (event.correlation_id) headers["x-correlation-id"] = event.correlation_id;
          headers["event-id"] = event.id;
          await this.producer.send({
            topic: this.topic,
            messages: [{
              key: event.request_id,
              headers,
              value: JSON.stringify({
                eventId: event.id,
                eventType: event.event_type,
                occurredAt: event.created_at.toISOString(),
                requestId: event.request_id,
                correlationId: event.correlation_id,
                request: event.payload
              })
            }]
          });
        } catch (error) {
          span.recordException(error instanceof Error ? error : new Error(String(error)));
          span.setStatus({ code: SpanStatusCode.ERROR });
          logWithTrace("error", "kafka_event_publish_failed", {
            eventId: event.id,
            requestId: event.request_id,
            error: error instanceof Error ? error.message : String(error)
          });
          throw error;
        } finally {
          span.end();
        }
      }));
  }

  async disconnect(): Promise<void> {
    if (this.connected) {
      await this.producer.disconnect();
      this.connected = false;
    }
  }
}
