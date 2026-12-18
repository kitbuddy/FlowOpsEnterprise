# ADR 0009: Prometheus, Grafana, OpenTelemetry, Jaeger and k6

- **Status:** Accepted for local observability and performance testing
- **Date:** 2026-12-17

## Context

FlowOps needs service metrics, dashboards, distributed traces and realistic
authenticated performance checks to diagnose a multi-service request flow.

## Decision

- Prometheus scrapes application metrics.
- Grafana visualizes Prometheus metrics using a provisioned FlowOps dashboard
  and is the intended place to configure alerts.
- OpenTelemetry instruments HTTP, Express, PostgreSQL and Redis and propagates
  trace context; OTLP exports to Jaeger.
- Jaeger provides trace search and span visualization.
- k6 generates authenticated local Compose traffic and reports load-test
  metrics/checks.

## Alternatives

- One hosted proprietary telemetry suite: could unify storage but adds
  vendor/cost coupling and is not currently configured.
- Metrics-only monitoring: lower complexity but insufficient for async
  cross-service traces.
- Synthetic-only testing: useful for uptime but does not produce controlled
  request load or concurrency behavior.

## Consequences and limitations

- Tool roles are distinct: k6 is load generation, Prometheus is metrics
  collection/query, Grafana is visualization/alerting UI, OpenTelemetry is
  instrumentation/context propagation, Jaeger is trace backend/UI.
- Current metrics cover HTTP, cache, limiter, breaker, lag and process data.
  No dedicated DB query histogram or Prometheus host resource metrics exist.
- Grafana alert routing/contact points are not proven configured.
- Local k6 results are diagnostic, not production capacity proof. P99 and
  throughput were not recorded in the verified Step 24 summary; 100/200-VU
  profiles remain unexecuted.
- Trace/metric labels and retention need cardinality/privacy review before
  production use.
