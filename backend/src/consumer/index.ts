import "../observability/instrumentation";
import { shutdownTelemetry } from "../observability/instrumentation";
import { KafkaRequestConsumer } from "./kafka-request.consumer";
import { NotificationRepository } from "./notification.repository";
import { pool } from "../database/pool";

function getBrokers(): string[] {
  const brokers = (process.env.KAFKA_BROKERS ?? "kafka:9092")
    .split(",")
    .map((broker) => broker.trim())
    .filter(Boolean);
  if (brokers.length === 0) {
    throw new Error("KAFKA_BROKERS must contain at least one broker");
  }
  return brokers;
}

function getPositiveInteger(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (raw === undefined) {
    return defaultValue;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

const consumer = new KafkaRequestConsumer(new NotificationRepository(), {
  brokers: getBrokers(),
  groupId: process.env.KAFKA_CONSUMER_GROUP ?? "flowops-request-notifications-v1",
  topic: process.env.KAFKA_REQUESTS_TOPIC ?? "flowops.request-events",
  deadLetterTopic: process.env.KAFKA_DLQ_TOPIC ?? "flowops.request-events.dlq",
  retryBaseMs: getPositiveInteger("KAFKA_RETRY_BASE_MS", 250)
});

let shutdownPromise: Promise<void> | undefined;

function shutdown(signal: NodeJS.Signals): void {
  if (shutdownPromise) {
    return;
  }

  console.info(JSON.stringify({
    level: "info",
    message: "consumer_shutdown_started",
    signal
  }));
  shutdownPromise = consumer.stop()
    .then(() => Promise.all([pool.end(), shutdownTelemetry()]))
    .then(() => console.info(JSON.stringify({
      level: "info",
      message: "consumer_shutdown_completed"
    })))
    .catch((error: unknown) => {
      console.error(JSON.stringify({
        level: "error",
        message: "consumer_shutdown_failed",
        error: error instanceof Error ? error.message : String(error)
      }));
      process.exitCode = 1;
    });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

consumer.start().catch((error: unknown) => {
  console.error(JSON.stringify({
    level: "error",
    message: "consumer_start_failed",
    error: error instanceof Error ? error.message : String(error)
  }));
  process.exitCode = 1;
  void shutdown("SIGTERM");
});
