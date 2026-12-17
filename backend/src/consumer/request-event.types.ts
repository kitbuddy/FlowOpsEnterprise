import { RequestEventType } from "../outbox/outbox.types";

export interface RequestEvent {
  eventId: string;
  eventType: RequestEventType;
  occurredAt: string;
  requestId: string;
  correlationId?: string | null;
  request: Record<string, unknown>;
}

export interface RequestEventProcessor {
  process(event: RequestEvent): Promise<"processed" | "duplicate">;
}

export interface OffsetCommitter {
  commit(topic: string, partition: number, nextOffset: string): Promise<void>;
}

export interface DeadLetterRecord {
  originalEvent: unknown;
  eventId: string | null;
  failureReason: string;
  retryCount: number;
  failedAt: string;
  source: {
    topic: string;
    partition: number;
    offset: string;
  };
}

export interface DeadLetterPublisher {
  publish(record: DeadLetterRecord): Promise<void>;
}

export interface StructuredLogger {
  log(
    level: "info" | "warn" | "error",
    message: string,
    fields: Record<string, unknown>
  ): void;
}

export interface KafkaMessageContext {
  topic: string;
  partition: number;
  offset: string;
  value: Buffer | null;
}
