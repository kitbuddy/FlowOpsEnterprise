import "./observability/instrumentation";
import { shutdownTelemetry } from "./observability/instrumentation";
import { createServer } from "node:http";
import {
  closeDatabasePool,
  closeRedisClient,
  createApp,
  requestListCache,
  requestRepository
} from "./app";
import { RequestService } from "./requests/request.service";
import { KafkaEventProducer } from "./outbox/kafka-event.producer";
import { OutboxPublisher } from "./outbox/outbox.publisher";
import { KafkaLagCollector } from "./observability/kafka-lag-collector";
import { RequestSocketServer } from "./realtime/request-socket.server";

const port = Number(process.env.PORT ?? 3000);
const server = createServer();
const requestSocketServer = new RequestSocketServer(server, {
  issuer: process.env.SOCKET_AUTH_ISSUER ?? "http://localhost:8080/realms/flowops",
  audience: process.env.SOCKET_AUTH_AUDIENCE ?? "flowops-api",
  jwksUrl: process.env.SOCKET_AUTH_JWKS_URL ??
    "http://localhost:8080/realms/flowops/protocol/openid-connect/certs",
  redisUrl: process.env.REDIS_URL ?? "redis://redis:6379",
  allowedOrigin: process.env.CORS_ORIGIN ?? "http://localhost:4200"
});
server.on("request", createApp(
  new RequestService(requestRepository, requestListCache, requestSocketServer)
));
const publisher = new OutboxPublisher(
  requestRepository,
  new KafkaEventProducer(),
  {
    pollIntervalMs: positiveIntegerEnv("OUTBOX_POLL_INTERVAL_MS", 1_000),
    batchSize: positiveIntegerEnv("OUTBOX_BATCH_SIZE", 50),
    leaseMs: positiveIntegerEnv("OUTBOX_LEASE_MS", 30_000),
    retryBaseMs: positiveIntegerEnv("OUTBOX_RETRY_BASE_MS", 1_000),
    retryMaxMs: positiveIntegerEnv("OUTBOX_RETRY_MAX_MS", 60_000)
  }
);
publisher.start();

const kafkaLagCollector = new KafkaLagCollector(
  getKafkaBrokers(),
  process.env.KAFKA_CONSUMER_GROUP ?? "flowops-request-notifications-v1",
  process.env.KAFKA_REQUESTS_TOPIC ?? "flowops.request-events",
  positiveIntegerEnv("KAFKA_LAG_POLL_INTERVAL_MS", 15_000)
);
void kafkaLagCollector.start();

void requestSocketServer.start().then(() => {
  server.listen(port, "0.0.0.0", () => {
    console.log(`FlowOps API listening on port ${port}`);
  });
}).catch((error: unknown) => {
  console.error("Could not start authenticated Socket.IO server", error);
  process.exitCode = 1;
});

let shutdownPromise: Promise<void> | undefined;

function shutdown(signal: NodeJS.Signals): void {
  if (shutdownPromise) {
    return;
  }

  console.log(`Received ${signal}; shutting down gracefully`);
  shutdownPromise = requestSocketServer.close()
    .then(() => Promise.all([publisher.stop(), kafkaLagCollector.stop()]))
    .then(() => {
      console.log("HTTP server, Kafka publisher, and metrics collector closed");
    })
    .catch((error: unknown) => {
      console.error("Failed to close HTTP server or Kafka publisher cleanly", error);
      process.exitCode = 1;
    });
  void shutdownPromise
    .finally(() => Promise.all([closeDatabasePool(), closeRedisClient(), shutdownTelemetry()]))
    .catch((error: unknown) => {
      console.error(JSON.stringify({
        level: "error",
        message: "application_dependencies_close_failed",
        error: error instanceof Error ? error.message : String(error)
      }));
      process.exitCode = 1;
    });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

function positiveIntegerEnv(name: string, defaultValue: number): number {
  const value = process.env[name];
  if (value === undefined || value === "") {
    return defaultValue;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function getKafkaBrokers(): string[] {
  const brokers = (process.env.KAFKA_BROKERS ?? "kafka:9092")
    .split(",")
    .map((broker) => broker.trim())
    .filter(Boolean);
  if (brokers.length === 0) {
    throw new Error("KAFKA_BROKERS must contain at least one broker");
  }
  return brokers;
}
