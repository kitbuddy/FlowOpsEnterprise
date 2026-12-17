import { context, propagation } from "@opentelemetry/api";
import { Consumer, Kafka, Producer } from "kafkajs";
import {
  DeadLetterPublisher,
  DeadLetterRecord,
  OffsetCommitter,
  RequestEventProcessor
} from "./request-event.types";
import { processWithRetryAndCommit } from "./request-event.handler";
import {
  startKafkaProcessingSpan,
  TraceMetadata,
  correlationIdFromContext
} from "../observability/tracing-context";

export class KafkaRequestConsumer implements OffsetCommitter, DeadLetterPublisher {
  private readonly consumer: Consumer;
  private readonly topic: string;
  private readonly deadLetterTopic: string;
  private readonly producer: Producer;
  private readonly retryBaseMs: number;
  private consumerConnected = false;
  private producerConnected = false;
  private started = false;

  constructor(
    private readonly processor: RequestEventProcessor,
    options: {
      brokers: string[];
      groupId: string;
      topic: string;
      deadLetterTopic: string;
      retryBaseMs: number;
    }
  ) {
    const kafka = new Kafka({
      clientId: process.env.KAFKA_CONSUMER_CLIENT_ID ?? "flowops-notifications",
      brokers: options.brokers,
      retry: {
        initialRetryTime: 300,
        retries: 8
      }
    });
    this.consumer = kafka.consumer({ groupId: options.groupId });
    this.producer = kafka.producer({ allowAutoTopicCreation: true });
    this.topic = options.topic;
    this.deadLetterTopic = options.deadLetterTopic;
    this.retryBaseMs = options.retryBaseMs;
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }

    await this.producer.connect();
    this.producerConnected = true;
    await this.consumer.connect();
    this.consumerConnected = true;
    await this.consumer.subscribe({ topic: this.topic, fromBeginning: true });
    this.started = true;
    await this.consumer.run({
      autoCommit: false,
      partitionsConsumedConcurrently: 1,
      eachMessage: async ({ topic, partition, message }) => {
        const headers = message.headers ?? {};
        const traceMetadata: TraceMetadata = {
          correlationId: headerValue(headers["x-correlation-id"]),
          traceparent: headerValue(headers.traceparent),
          tracestate: headerValue(headers.tracestate)
        };
        await startKafkaProcessingSpan(traceMetadata, headerValue(headers["event-id"]), async () =>
          processWithRetryAndCommit(
            {
              topic,
              partition,
              offset: message.offset,
              value: message.value
            },
            this.processor,
            this,
            this,
            { retryBaseMs: this.retryBaseMs }
          )
        );
      }
    });
  }

  async publish(record: DeadLetterRecord): Promise<void> {
    const headers: Record<string, string> = {};
    propagation.inject(context.active(), headers);
    const correlationId = correlationIdFromContext();
    if (correlationId) headers["x-correlation-id"] = correlationId;
    await this.producer.send({
      topic: this.deadLetterTopic,
      acks: -1,
      messages: [{
        key: record.eventId,
        headers,
        value: JSON.stringify(record)
      }]
    });
  }

  async commit(topic: string, partition: number, nextOffset: string): Promise<void> {
    await this.consumer.commitOffsets([{ topic, partition, offset: nextOffset }]);
  }

  async stop(): Promise<void> {
    const errors: unknown[] = [];
    if (this.started) {
      this.started = false;
      try {
        await this.consumer.stop();
      } catch (error) {
        errors.push(error);
      }
    }

    if (this.consumerConnected) {
      try {
        await this.consumer.disconnect();
      } catch (error) {
        errors.push(error);
      }
      this.consumerConnected = false;
    }
    if (this.producerConnected) {
      try {
        await this.producer.disconnect();
      } catch (error) {
        errors.push(error);
      }
      this.producerConnected = false;
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "Failed to stop Kafka request consumer cleanly");
    }
  }

}

function headerValue(value: string | Buffer | (string | Buffer)[] | undefined): string | null {
  const first = Array.isArray(value) ? value[0] : value;
  if (first === undefined) return null;
  return Buffer.isBuffer(first) ? first.toString("utf8") : first;
}
