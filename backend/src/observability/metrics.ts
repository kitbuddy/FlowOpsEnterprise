import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";

export const metricsRegistry = new Registry();
metricsRegistry.setDefaultLabels({ service: "flowops-api" });
collectDefaultMetrics({ register: metricsRegistry });

export const apiRequestsTotal = new Counter({
  name: "flowops_api_requests_total",
  help: "Total HTTP requests handled by the API",
  labelNames: ["method", "route", "status_code"] as const,
  registers: [metricsRegistry]
});

export const apiRequestDurationSeconds = new Histogram({
  name: "flowops_api_request_duration_seconds",
  help: "HTTP request duration in seconds",
  labelNames: ["method", "route", "status_code"] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [metricsRegistry]
});

export const apiErrorsTotal = new Counter({
  name: "flowops_api_errors_total",
  help: "Total HTTP client and server error responses",
  labelNames: ["method", "route", "status_code"] as const,
  registers: [metricsRegistry]
});

export const requestListCacheTotal = new Counter({
  name: "flowops_request_list_cache_total",
  help: "Request list cache lookups by outcome",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry]
});

export const rateLimitRequestsTotal = new Counter({
  name: "flowops_rate_limit_requests_total",
  help: "Rate limit decisions by outcome",
  labelNames: ["outcome"] as const,
  registers: [metricsRegistry]
});

export const circuitBreakerState = new Gauge({
  name: "flowops_circuit_breaker_state",
  help: "Circuit breaker state (1 for active state; CLOSED=0, HALF_OPEN=1, OPEN=2)",
  labelNames: ["circuit", "state"] as const,
  registers: [metricsRegistry]
});

export const kafkaConsumerLag = new Gauge({
  name: "flowops_kafka_consumer_lag",
  help: "Kafka consumer group lag by topic partition",
  labelNames: ["group", "topic", "partition"] as const,
  registers: [metricsRegistry]
});

export const kafkaLagCollectionSuccess = new Gauge({
  name: "flowops_kafka_lag_collection_success",
  help: "Whether the latest Kafka lag collection succeeded",
  registers: [metricsRegistry]
});

setCircuitBreakerState("yugabyte_read", "CLOSED");

export function recordCacheOutcome(outcome: "hit" | "miss"): void {
  requestListCacheTotal.labels(outcome).inc();
}

export function setCircuitBreakerState(
  circuit: string,
  state: "CLOSED" | "OPEN" | "HALF_OPEN"
): void {
  for (const candidate of ["CLOSED", "OPEN", "HALF_OPEN"] as const) {
    circuitBreakerState.labels(circuit, candidate).set(candidate === state ? 1 : 0);
  }
}
