# Operations Runbook

This runbook documents safe, non-destructive diagnosis for the existing local
Compose environment and the intended first-response approach for a future
deployment. Do not use load, stress, fault-injection, or destructive commands
against production or shared environments. Run them only in an explicitly
authorized, isolated non-production environment.

## Service map and observability

- **k6** creates authenticated request load and reports latency, checks,
  throughput and separate 429 counts.
- **Prometheus** scrapes the API `/metrics` endpoint every 15 seconds.
- **Grafana** displays the provisioned FlowOps dashboard with Prometheus as a
  data source; alerting requires separately configured and verified contact
  points.
- **OpenTelemetry** instruments API/consumer HTTP, Express, PostgreSQL and
  Redis operations and exports trace data using OTLP.
- **Jaeger** stores and visualizes traces for service/operation-level analysis.

Local UIs use the Compose defaults: Grafana `http://localhost:3001`,
Prometheus `http://localhost:9090`, Jaeger `http://localhost:16686`, and
YugabyteDB admin `http://localhost:7001`. Do not copy secret files or include
tokens in logs, tickets, terminal output or command-history documentation.

## Safe local status checks

From the repository root, these commands inspect service state and Compose
configuration without deleting volumes:

```sh
docker compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Health}}'
docker compose config --quiet
curl --fail --silent --show-error http://localhost:3000/health/live
curl --fail --silent --show-error http://localhost:3000/health/ready
```

`/health/live` tests process liveness. `/health/ready` tests database
readiness; Redis degradation does not currently make it unready. Health checks
do not prove that all downstream features or the consumer are healthy.

## First-response diagnostic sequence

1. Identify the affected user action, time window, API instance, status code,
   correlation ID, and recent deploy/config change. Redact bearer tokens,
   cookies, request PII and secret values.
2. Check liveness/readiness for each API and Compose health status. Avoid
   repeatedly restarting healthy dependencies before capturing diagnostics.
3. In Grafana, inspect API request rate, P95 latency, errors, cache outcomes,
   rate-limit decisions, Kafka consumer lag and circuit-breaker state over the
   same time window.
4. Query Prometheus for the matching route and time range. Example:

   ```promql
   sum by (method, route, status_code) (rate(flowops_api_requests_total[5m]))
   histogram_quantile(0.95, sum by (le, route) (rate(flowops_api_request_duration_seconds_bucket[5m])))
   rate(flowops_rate_limit_requests_total{outcome="limited"}[5m])
   max by (group, topic, partition) (flowops_kafka_consumer_lag)
   ```

5. Search Jaeger by service, operation and time window; correlate using trace
   context/correlation ID when present. Inspect DB/Redis child spans and
   downstream errors rather than assuming the HTTP handler is the bottleneck.
6. Check Docker resource snapshots only in local/test environments; snapshots
   are not peak measurements:

   ```sh
   docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}'
   ```

7. Record the observed evidence, scope, mitigation, rollback decision and
   verification result. Escalate incidents using the organization’s approved
   on-call process; none is configured in this repository.

## Symptom playbooks

### 401 or 403 on a protected operation

- **401** indicates a missing/invalid/expired token or a JWT verification
  failure; check Keycloak reachability, issuer/audience alignment, token
  expiry, JWKS rotation and system clock. Do not paste the token into
  diagnostics.
- **403** indicates the token was accepted but lacks the required role or
  ownership scope. Verify role assignment and the requested operation.
- Confirm that browser login uses OIDC authorization code + PKCE. Do not
  weaken JWT validation or grant additional roles as a troubleshooting shortcut.

### 429 and `Retry-After`

The Redis-backed token bucket is distributed across API instances and defaults
to 100 requests/minute per client IP. A 429 is an admission-policy outcome,
not proof that the API or database is saturated. Check `Retry-After`, limiter
metrics, client-IP forwarding configuration and legitimate caller burst
patterns. Do not disable auth or the limiter; revise capacity only through
reviewed non-production policy and load testing.

### 503 or open database circuit breaker

Inspect YugabyteDB health, API readiness, DB request spans and circuit-breaker
state. The breaker opens after the configured failure threshold, applies a
timeout and later permits a half-open recovery probe. Cached list results may
still be available, but stale cache data is not a general substitute for
database writes. Avoid restart loops; verify recovery before retrying clients.

### Rising Kafka lag, outbox age or DLQ volume

Check the separately running consumer and Kafka broker, then inspect lag,
outbox retry/backlog metrics, consumer logs and DLQ metadata. Consumer offsets
are committed after notification persistence or acknowledged DLQ publication.
Do not delete/replay messages ad hoc. Preserve the event ID and failure
metadata, establish whether a message is transient or poison, and use an
approved replay procedure after validating idempotency and ordering effects.

### Socket.IO updates missing

Verify JWT handshake acceptance, token expiry, API instance health and Redis
adapter connectivity. Confirm the client reconnected and performed its
authoritative page reload. Socket updates are notifications, not a durable
source of truth. For cross-instance behavior, use the authorized Redis-enabled
integration test only in isolated test infrastructure.

### Traces or metrics missing

Check that Prometheus can access the protected metrics endpoint with its
mounted secret and that the target is `UP`; never print or expose the secret.
For traces, verify the OTLP endpoint/service name and Jaeger health. OpenTelemetry
export failure must not be confused with request failure unless explicit
telemetry health evidence shows application impact. Dashboard absence may be a
provisioning/data-source issue; validate the raw metric/query first.

## Performance investigation guardrails

Use the scripts and preconditions in
[`PERFORMANCE_TESTING.md`](PERFORMANCE_TESTING.md). Smoke/baseline must pass
before increasing load. The local 50-VU run reached the 100-per-minute
per-IP limiter and is not an application capacity measurement. The 100- and
200-VU profiles are configured but unrun. Never send these scenarios to
production, shared QA, or an environment without explicit authorization and
an agreed test window.

## Shutdown, recovery and data safety

For local development, `docker compose down` stops services but retains named
database data; `docker compose down -v` deletes persisted volumes and is
destructive. Do not use the latter except for an explicitly disposable local
environment after confirming data loss is acceptable.

The API has SIGINT/SIGTERM cleanup for Socket.IO, publisher/lag collection,
database, Redis and telemetry, but the HTTP listener is not explicitly closed
by the current shutdown handler. Treat graceful API shutdown as a known gap;
do not claim a production drain guarantee. Consumer lifecycle is separate.
Before production, implement and test bounded HTTP/consumer drain and prove
database backup restore, Kafka/DLQ recovery, and defined RPO/RTO.
