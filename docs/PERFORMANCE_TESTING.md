# FlowOps Enterprise Performance Testing

FlowOps uses Grafana k6 to exercise the authenticated REST API against the
local Docker Compose stack. The tests retain Keycloak JWT authentication,
Redis-backed request caching and rate limiting, database transactions, and
the normal Kafka outbox/consumer path. They are intentionally restricted to
`localhost` or the Compose `api` service; do not point them at production or
shared environments.

## What is exercised

`performance/k6/workflow.js` runs a tagged, isolated workflow for every
virtual-user iteration:

1. List pending requests with pagination, status filtering, and a run-specific
   title search as an authenticated employee.
2. Create a request as that employee.
3. Approve or reject it as an authenticated approver, alternating decisions
   by virtual-user number.
4. Search and filter for the transitioned request, repeat the same query as a
   cache-hit candidate, then issue a unique-search query as a cache-miss
   candidate.
5. Check successful HTTP status, JSON shape, pagination, request ID/status,
   filtered result correctness, and correlation ID.

The Keycloak tokens are obtained once in k6 setup and reused for API traffic;
Keycloak credentials are read from the ignored local `.env`, passed through
container environment variables, and never written in the scripts or output.
The run ID defaults to a unique generated value and may be set with
`TEST_RUN_ID`. Created records have titles beginning with that ID. The API has
no delete endpoint, so these tagged rows remain in the local database; use a
disposable local database/volume when data cleanup is required.

`performance/k6/rate-limit.js` is a separate, deliberately bounded policy
check. It sends one authenticated request at a time, defaults to 110 requests
against the Compose limit of 100 per minute, and refuses a request count above
twice the configured capacity. It expects successful responses or `429` with
a positive `Retry-After`; it does not change or disable rate limiting. Run it
separately and allow the bucket to refill before another performance run.

## Configure and run locally

Requirements: Docker Compose, the project’s local Keycloak role users, and the
usual FlowOps local-only secrets. From the repository root:

```sh
sh scripts/init-local-development.sh
docker compose up --build -d
docker compose exec api node dist/migrations/run.js
sh scripts/provision-keycloak-test-users.sh
docker compose config --quiet
```

The existing setup script generates local test credentials in ignored `.env`.
Do not print, commit, or copy that file. `k6` runs as a one-off Compose
container using the read-only `performance/k6` mount:

```sh
docker compose --profile performance run --rm -e K6_VUS=1 -e K6_ITERATIONS_PER_VU=1 k6 run /performance/workflow.js
docker compose --profile performance run --rm -e K6_VUS=10 -e K6_ITERATIONS_PER_VU=1 k6 run /performance/workflow.js
```

Scenario configuration is environment-driven. Run the scenarios in order,
inspect API health and resource usage between runs, and stop if the stack
becomes unhealthy or resource use approaches the host limit:

| Scenario | VUs | Suggested iterations per VU | Notes |
| --- | ---: | ---: | --- |
| Smoke | 1 | 1 | CI-sized authenticated workflow check. |
| Baseline | 10 | 1 | Initial repeatable local baseline. |
| Load | 50 | 1 | Proceed only after smoke/baseline are healthy; the shared IP limiter can return `429`. |
| Higher load | 100 | 1 | Controlled concurrency check; monitor Docker and Prometheus continuously. |
| Stress | Up to 200 | 1 initially | Manual only. Increase iterations only when the host and dependencies remain stable. |

After lower profiles pass, the additional manual profiles use the same script
and retain all API policies:

```sh
docker compose --profile performance run --rm -e K6_VUS=50 -e K6_ITERATIONS_PER_VU=1 k6 run /performance/workflow.js
docker compose --profile performance run --rm -e K6_VUS=100 -e K6_ITERATIONS_PER_VU=1 k6 run /performance/workflow.js
docker compose --profile performance run --rm -e K6_VUS=200 -e K6_ITERATIONS_PER_VU=1 k6 run /performance/workflow.js
```

Set `K6_VUS`, `K6_ITERATIONS_PER_VU`, and optionally `K6_MAX_DURATION` to
select a profile. Each workflow uses about six API requests plus the setup
token exchanges; the request limiter is keyed by source IP across API
instances and defaults to 100 requests per minute. At higher concurrency,
`429` is an expected policy signal and is measured separately as
`http_429_rate`; it is not counted as an unexpected HTTP error. The initial
workflow thresholds apply to API response latency (not Keycloak token
exchange): P95 below 500 ms, P99 below 1000 ms, unexpected HTTP errors below
1%, and business correctness errors below 1%.

The rate-limit policy check is manual:

```sh
docker compose --profile performance run --rm k6 run /performance/rate-limit.js
```

`RATE_LIMIT_TEST_REQUESTS` defaults to 110, `API_RATE_LIMIT_PER_MINUTE` defaults
to the Compose API setting (100), and requests may be set up to twice that
capacity. A policy check should observe at least one `429`. Its final summary
includes the separate `rate_limit_responses` counter.

## Observability and measurements

Keep the existing Prometheus and Grafana services running. Grafana is at
`http://localhost:3001`, Prometheus at `http://localhost:9090`, the YugabyteDB
admin UI at `http://localhost:7001`, and Jaeger at `http://localhost:16686`.
The provisioned FlowOps dashboard includes API request rate and P95 latency.
The API’s `/metrics` endpoint remains protected by the ADMIN JWT or mounted
Prometheus scrape token.

Useful PromQL during and after a run:

```promql
sum by (method, route, status_code) (rate(flowops_api_requests_total[5m]))
histogram_quantile(0.95, sum by (le, route) (rate(flowops_api_request_duration_seconds_bucket[5m])))
sum(rate(flowops_request_list_cache_total{outcome="hit"}[5m]))
/
sum(rate(flowops_request_list_cache_total[5m]))
rate(flowops_rate_limit_requests_total{outcome="limited"}[5m])
max by (group, topic, partition) (flowops_kafka_consumer_lag)
flowops_kafka_lag_collection_success
```

Collect local container CPU and memory before, during, and after the scenario:

```sh
docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}'
```

Use the YugabyteDB admin UI and Jaeger traces for database and downstream
diagnostics. The current API exports HTTP latency/error, cache outcome,
limiter decision, circuit-breaker, and Kafka consumer-lag metrics. It does not
export a dedicated database query-latency histogram or host/container resource
metrics to Prometheus; Docker stats, YugabyteDB diagnostics, and traces are
the available measurements. k6 reports request throughput, latency
distributions, checks, unexpected errors, and `429` counts in its summary.
Record time window and test profile when comparing Grafana/Prometheus results.

## Results, limitations, and recommendations

No performance result is asserted until a test has actually run in the target
local environment. Record the date, host/Compose resource allocation, image
versions, test variables, k6 summary, Prometheus/Grafana time window, Docker
CPU/memory, cache-hit ratio, limiter responses, database observations, and
Kafka consumer lag here after each measured run. Local results are diagnostic
only; they do not establish production capacity.

The main current capacity constraint expected from the configuration is the
shared 100-requests-per-minute IP token bucket. Workflows intentionally use
real mutation endpoints and invalidate the request-list cache on create and
decision, which affects cache hit rates under concurrent writes. The default
YugabyteDB Compose deployment is a single local node, and Kafka is a single
broker; neither represents a production cluster.

Optimization recommendations must be tied to observed data. First compare
the cached and unique-search list trends and Redis hit/miss counters; then
correlate request latency with YugabyteDB activity, Redis health, circuit
breaker state, Kafka lag, and container CPU/memory. Only consider changing
indexes, cache TTL, pool sizing, or limiter capacity after isolating the
bottleneck and reviewing the security/operational impact.

### Initial local results

The following are actual one-iteration runs against the local Compose stack
on 2026-12-17, not production capacity estimates. Host: macOS, 8 logical CPUs,
16 GiB RAM. Docker Engine reported 29.1.2 and Compose 2.40.3; Docker stats
reported a 7.653 GiB per-container memory limit. The stack used the existing
single-node YugabyteDB, single-broker Kafka, Redis 7.4, Keycloak 26.3.2,
Prometheus 2.55.1, and Grafana 11.4.0 Compose services. Smoke and baseline
passed all business checks and latency thresholds:

| Profile | Iterations / API requests | API P95 | API max | Unexpected HTTP / business errors | HTTP 429 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Smoke, 1 VU | 1 / 6 | 17.93 ms | 18.32 ms | 0 / 0 | 0 |
| Baseline, 10 VUs | 10 / 60 | 100.96 ms | 112.87 ms | 0 / 0 | 0 |
| Load, 50 VUs | 50 started / 134 API requests | 235.64 ms | 241.26 ms | 0 / 0 | 50 (37.31%) |

The 50-VU result stayed under the configured P95/P99 limits, but the
100-requests-per-minute per-IP token bucket returned `429` for 37.31% of API
requests. This burst did not complete the request workflows, so it is evidence
of rate limiting, not a 50-user throughput or application-capacity result.
Testing was stopped at 50 VUs: higher bursts would mostly measure the same
limiter behavior. The 100- and 200-VU profiles are configured but were not run.

The dedicated rate-limit probe sent 110 authenticated API requests after
allowing the bucket to refill. It observed 10 `429` responses (each with a
positive `Retry-After`), 100 admitted API responses, 210/210 checks passing,
and zero unexpected HTTP errors. In that run, the combined k6 HTTP request
count was 111 because the separate Keycloak token exchange is also included
in the built-in HTTP summary.

The final smoke rerun measured cached-list candidate P95 at 1.32 ms and
unique-search candidate P95 at 4.82 ms; the baseline measured 14.65 ms and
13.65 ms respectively. The tiny samples show no consistent cache performance
advantage. After the 50-VU run, Prometheus exposed cumulative cache counters
of 20 hits and 65 misses, and Kafka consumer lag was 0 for partition 0. Those
counters included prior local test traffic and are not attributable solely
to the k6 runs.

For an additional isolated 1-VU workflow, Prometheus cache counters advanced
from 119 hits / 66 misses to 120 hits / 69 misses after the scrape interval:
one cache hit and three misses, matching the repeated-query candidate and the
other unique list queries. This is a per-run counter delta, not a statistically
meaningful cache-hit-rate benchmark. Jaeger contained two PostgreSQL query
child spans under request-list traces, with observed durations of 0.833 ms and
1.585 ms; the small trace sample is diagnostic only and is not reported as a
database P95.

A post-load `docker stats` snapshot (not a peak sample) showed the primary API
at 3.71% CPU / 70.89 MiB, YugabyteDB at 5.38% / 287.6 MiB, and Kafka at 4.08% /
787 MiB; all Compose health checks remained healthy. The current instrumentation
does not provide a database-query latency histogram or Prometheus host resource
metrics, so no standalone database latency or peak-resource claim is made.
Jaeger traces and the YugabyteDB admin UI remain available for deeper
per-operation diagnosis.

For the current local configuration, the observed first constraint is the
shared IP limiter, not demonstrated CPU or memory saturation. Use a paced
arrival profile that stays within the configured request budget when comparing
application latency, and retain limiter responses in reports. If a separate
higher-capacity test environment is needed, configure its limit explicitly
and review that policy before testing; do not disable authentication or rate
limiting.
