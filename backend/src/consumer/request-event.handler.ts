import {
  DeadLetterPublisher,
  DeadLetterRecord,
  KafkaMessageContext,
  OffsetCommitter,
  RequestEvent,
  RequestEventProcessor,
  StructuredLogger
} from "./request-event.types";
import { logWithTrace } from "../observability/tracing-context";

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const eventTypes = new Set(["REQUEST_CREATED", "REQUEST_APPROVED", "REQUEST_REJECTED"]);
const transientErrorCodes = new Set([
  "40001",
  "40P01",
  "53300",
  "57P01",
  "57P02",
  "57P03",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "EPIPE",
  "ENETUNREACH",
  "ETIMEDOUT",
  "EAI_AGAIN"
]);

export const MAX_PROCESSING_RETRIES = 3;

export class TransientProcessingError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TransientProcessingError";
  }
}

interface RetryOptions {
  retryBaseMs: number;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => Date;
  logger?: StructuredLogger;
}

const defaultLogger: StructuredLogger = {
  log(level, message, fields): void {
    logWithTrace(level, message, fields);
  }
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasTransientCode(error: unknown, seen = new Set<unknown>()): boolean {
  if (!isRecord(error) || seen.has(error)) {
    return false;
  }
  seen.add(error);

  const code = error["code"] ?? error["errno"];
  if (typeof code === "string" && (transientErrorCodes.has(code) || code.startsWith("08"))) {
    return true;
  }
  return hasTransientCode(error["cause"], seen);
}

export function isTransientProcessingError(error: unknown): boolean {
  return error instanceof TransientProcessingError || hasTransientCode(error);
}

export function parseRequestEvent(value: Buffer | null): RequestEvent {
  if (!value) {
    throw new Error("Kafka request event has an empty value");
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(value.toString("utf8"));
  } catch (error) {
    throw new Error("Kafka request event contains invalid JSON", { cause: error });
  }

  if (
    !isRecord(decoded) ||
    typeof decoded["eventId"] !== "string" ||
    !uuidPattern.test(decoded["eventId"]) ||
    typeof decoded["requestId"] !== "string" ||
    !uuidPattern.test(decoded["requestId"]) ||
    typeof decoded["eventType"] !== "string" ||
    !eventTypes.has(decoded["eventType"]) ||
    typeof decoded["occurredAt"] !== "string" ||
    !isRecord(decoded["request"])
  ) {
    throw new Error("Kafka request event has an invalid shape");
  }

  return {
    eventId: decoded["eventId"],
    eventType: decoded["eventType"] as RequestEvent["eventType"],
    occurredAt: decoded["occurredAt"],
    requestId: decoded["requestId"],
    ...(typeof decoded["correlationId"] === "string"
      ? { correlationId: decoded["correlationId"] }
      : {}),
    request: decoded["request"]
  };
}

function getOriginalEvent(value: Buffer | null): unknown {
  if (!value) {
    return null;
  }
  const raw = value.toString("utf8");
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function getEventId(originalEvent: unknown): string | null {
  return isRecord(originalEvent) && typeof originalEvent["eventId"] === "string"
    ? originalEvent["eventId"]
    : null;
}

function createDeadLetterRecord(
  message: KafkaMessageContext,
  failureReason: string,
  retryCount: number,
  now: () => Date
): DeadLetterRecord {
  const originalEvent = getOriginalEvent(message.value);
  return {
    originalEvent,
    eventId: getEventId(originalEvent),
    failureReason,
    retryCount,
    failedAt: now().toISOString(),
    source: {
      topic: message.topic,
      partition: message.partition,
      offset: message.offset
    }
  };
}

async function publishDeadLetterAndCommit(
  message: KafkaMessageContext,
  failureReason: string,
  retryCount: number,
  publisher: DeadLetterPublisher,
  committer: OffsetCommitter,
  now: () => Date,
  logger: StructuredLogger
): Promise<"dead-lettered"> {
  const record = createDeadLetterRecord(message, failureReason, retryCount, now);
  try {
    await publisher.publish(record);
  } catch (error) {
    logger.log("error", "request_event_dead_letter_publish_failed", {
      eventId: record.eventId,
      failureReason: errorMessage(error),
      retryCount,
      topic: message.topic,
      partition: message.partition,
      offset: message.offset
    });
    throw error;
  }
  logger.log("error", "request_event_dead_lettered", {
    eventId: record.eventId,
    failureReason,
    retryCount,
    failedAt: record.failedAt,
    topic: message.topic,
    partition: message.partition,
    offset: message.offset
  });
  await committer.commit(message.topic, message.partition, (BigInt(message.offset) + 1n).toString());
  return "dead-lettered";
}

export async function processWithRetryAndCommit(
  message: KafkaMessageContext,
  processor: RequestEventProcessor,
  publisher: DeadLetterPublisher,
  committer: OffsetCommitter,
  options: RetryOptions
): Promise<"processed" | "duplicate" | "dead-lettered"> {
  const logger = options.logger ?? defaultLogger;
  const sleep = options.sleep ?? ((milliseconds: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const now = options.now ?? (() => new Date());

  let event: RequestEvent;
  try {
    event = parseRequestEvent(message.value);
  } catch (error) {
    return publishDeadLetterAndCommit(
      message,
      errorMessage(error),
      0,
      publisher,
      committer,
      now,
      logger
    );
  }

  let retryCount = 0;
  while (true) {
    let result: "processed" | "duplicate";
    try {
      result = await processor.process(event);
    } catch (error) {
      const failureReason = errorMessage(error);
      if (!isTransientProcessingError(error)) {
        return publishDeadLetterAndCommit(
          message,
          failureReason,
          retryCount,
          publisher,
          committer,
          now,
          logger
        );
      }

      if (retryCount === MAX_PROCESSING_RETRIES) {
        return publishDeadLetterAndCommit(
          message,
          failureReason,
          retryCount,
          publisher,
          committer,
          now,
          logger
        );
      }

      const backoffMs = options.retryBaseMs * 2 ** retryCount;
      retryCount++;
      logger.log("warn", "request_event_processing_retry", {
        eventId: event.eventId,
        failureReason,
        retryCount,
        maxRetries: MAX_PROCESSING_RETRIES,
        backoffMs,
        topic: message.topic,
        partition: message.partition,
        offset: message.offset
      });
      await sleep(backoffMs);
      continue;
    }

    if (result === "duplicate") {
      logger.log("info", "request_event_duplicate_skipped", {
        eventId: event.eventId,
        topic: message.topic,
        partition: message.partition,
        offset: message.offset
      });
    } else {
      logger.log("info", "request_event_processed", {
        eventId: event.eventId,
        topic: message.topic,
        partition: message.partition,
        offset: message.offset,
        retryCount
      });
    }
    await committer.commit(message.topic, message.partition, (BigInt(message.offset) + 1n).toString());
    return result;
  }
}
