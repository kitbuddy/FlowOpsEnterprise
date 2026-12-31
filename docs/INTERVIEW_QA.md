# Senior Engineering Interview Questions and Answers

These answers describe the checked-in implementation and observed local/CI
behavior as of 2026-12-17. They distinguish evidence from future plans.

## Architecture and data

### 1. Why use a transactional outbox instead of writing to YugabyteDB and Kafka directly?

The request row and outbox event are committed in the same database
transaction. This prevents a committed request from losing its corresponding
event if the process exits before publishing. A separate publisher leases
outbox rows, sends to Kafka and retries failures. Delivery remains at-least-once
because the database and Kafka do not share an atomic commit; consumers use the
event ID for deduplication.

### 2. Is the workflow exactly-once?

No. The outbox and Kafka producer can redeliver after ambiguous failures.
Notification persistence and the `processed_events` insert are transactional,
so duplicate event IDs do not create duplicate notifications. This is
idempotent consumption over at-least-once delivery, not exactly-once transport.

### 3. What is the distinction between the API and Kafka consumer processes?

The API starts its socket server, outbox publisher and lag collector. The
notification consumer is a separate Compose process. Consumer code supports
manual offset commits, retries and DLQ, but its lifecycle is not started from
the API entry point. Production orchestration must run and monitor it
separately.

### 4. How does cache invalidation avoid a stale repopulation race?

List cache keys include request parameters and a generation namespace.
Successful mutations advance/invalidate the generation. A read that started
before invalidation checks that its generation is still current before
repopulating Redis; otherwise it avoids writing a stale value. Redis failures
fall back to YugabyteDB for list reads.

### 5. What does the circuit breaker protect?

The database read path uses a failure threshold, execution timeout, OPEN and
HALF_OPEN behavior and a recovery interval. It is not a general circuit breaker
for every dependency or mutation path. Cached list data can sometimes serve
while reads are degraded, but writes still depend on the database.

## Security and realtime

### 6. How is user identity established?

Angular uses Keycloak OIDC authorization code with PKCE. The API verifies the
access-token signature through JWKS and checks issuer, audience, expiration
and subject. Ownership derives from the validated subject, never a client
`created_by` field. Server-side role middleware enforces EMPLOYEE, APPROVER
and ADMIN permissions; UI guards alone are not authorization.

### 7. How do you protect Socket.IO events across instances?

The Socket.IO handshake uses JWT verification, then the server assigns
user/role rooms based on validated claims. Redis adapter pub/sub fans events
between API instances. Employees receive only owned-request updates and
approvers/admins have broader workflow visibility. On reconnect the UI reloads
current state because socket events are not durable.

### 8. What was behind the intermittent `ERR_HTTP_HEADERS_SENT` test failure?

The invalid-token test used Engine.IO's default HTTP long-polling transport.
Even after handshake rejection, a delayed polling write could reach
`ServerResponse.writeHead` after headers had been sent. A traced full-suite
reproduction identified `Polling.doWrite`. The test now uses WebSocket for
that rejected-auth case, and teardown awaits client disconnects and closes
Socket.IO/Redis/HTTP/JWKS resources. Ten repeated full Redis-enabled backend
suites passed after the fix; hosted Compose CI also passed.

## Performance and operations

### 9. What did Step 24 establish?

The 1-VU smoke completed one workflow and six API requests with P95 17.93 ms,
zero unexpected/business errors and no 429s. The 10-VU baseline completed ten
workflows / 60 API requests with P95 100.96 ms, zero unexpected/business
errors and no 429s. At 50 VUs, P95 was 235.64 ms but 50 of 134 API requests
were 429 (37.31%). The configured per-IP limit is 100 requests per minute, so
the burst demonstrated rate-limit saturation, not maximum application
capacity. P99 and throughput were not recorded. 100 and 200 VUs are configured
but were not run.

### 10. Why keep HTTP 429 separate from unexpected errors?

429 is an intentional rate-limiter decision with `Retry-After`, not an
unhandled server failure. Reporting it separately reveals policy saturation
without conflating it with unexpected 5xx/business failures. It still means
the tested workflow may not have completed, so latency/error summaries must
not be presented as unconstrained application capacity.

### 11. What performance evidence is missing?

The current result set has no recorded P99 or throughput figure, no adequate
cache-hit ratio, no statistically meaningful database latency distribution,
and no sampled peak host-resource data. Kafka lag was zero for partition 0 at
one post-load observation. A two-span DB sample cannot establish a percentile.
The 50-VU burst was constrained by rate limiting.

### 12. What are the roles of the observability tools?

k6 generates test traffic; Prometheus scrapes metrics; Grafana queries and
visualizes Prometheus data and can alert when alert routing is configured;
OpenTelemetry instruments code and propagates trace context; Jaeger stores
and visualizes traces. A dashboard is not itself proof of a functioning alert
path. Database query latency and host/container metrics are not currently
exposed as dedicated Prometheus series.

## Dependency and CI incidents

### 13. Why did the Angular dependency workflow fail?

An automated update mixed `@angular/build` 22.x with Angular compiler and
framework 21.x. Their peer ranges are incompatible, so `npm ci` failed with
`ERESOLVE`. Angular 21 was kept; dependency updates were grouped and
unreviewed Angular 22 majors were restricted. The checked-in main dependency
set is verified by clean install, lint, build and frontend tests. Do not use
`--force` or `--legacy-peer-deps`.

### 14. Why was Express 5 not merged?

Express 5 changed default query parsing behavior: bracketed `search[value]`
input no longer produced the nested object the existing validation expected.
A malformed-search test returned 200 rather than 400. Express 4 was retained
and Dependabot version-update majors were restricted; security updates remain
available. A future Express 5 migration needs explicit parser/validation
compatibility tests.

### 15. What was incompatible in the OpenTelemetry update?

The grouped update contained `@opentelemetry/instrumentation-express@0.74.1`,
which required `@opentelemetry/api ^1.10.0`, while the proposed tree resolved
API 1.9.1 and older OTel components had different peer ranges. The set failed
at clean installation. The update was deferred rather than bypassing peer
resolution; a future coordinated set must clean-install and pass backend tests.

### 16. Why did Trivy fail despite HIGH/CRITICAL configuration?

The action's SARIF mode included all severities unless
`limit-severities-for-sarif` was enabled. A MEDIUM Alpine finding therefore
failed the scan despite the intended HIGH/CRITICAL gate. Setting
`limit-severities-for-sarif: true` made SARIF respect the configured severities
without disabling scanning or suppressing the finding. Both image scans passed
after correction.

A later scan caught separate, real HIGH findings: Alpine BusyBox-family
packages at `1.38.0-r9` and the transitive Socket.IO dependency `ws@8.23.3`.
The runtime image now upgrades Alpine packages during build and the compatible
lockfile resolves `ws@8.23.4`. A local Trivy 0.70.0 scan then reported zero
HIGH/CRITICAL findings. This local verification does not replace the required
hosted scan of the pushed image.

### 17. How did CI validate the Step 24 performance work?

The Compose integration job started the real local service dependencies and
two APIs, applied migrations twice, provisioned ephemeral local-only Keycloak
identities and ran a 1-VU authenticated k6 smoke workflow before contract,
auth and realtime tests. CI then built and scanned both images. Hosted run #41
passed for the performance implementation; run #42 also passed for the
command-history documentation commit.

## Future architecture and judgment

### 18. Is the application ready for production?

Not based on the available evidence. The application has production-oriented
controls, but the verified environment is local Compose. There is no deployed
HA topology, backup/restore proof, defined RPO/RTO, protected environment
deployment pipeline, artifact promotion, verified alert routing, or 100/200
VU capacity evidence. The production-readiness checklist identifies these
gaps.

### 19. What is proposed for AWS?

The proposal uses S3/CloudFront for static assets, ALB and EKS for services,
MSK for Kafka, ElastiCache for Redis, YugabyteDB in a separately validated
supported topology, Terraform for infrastructure, HPA for pod resource
scaling, KEDA for event-driven consumer scaling and Karpenter for node
capacity. None is provisioned or implemented by this repository.

### 20. What would be a safe release and rollback?

Build and scan an immutable release candidate, validate it in isolated QA and
staging, then promote the same digest with manual production approval.
Use expand-contract schema changes and roll the application back to a
previous known-good image if health/SLO checks fail. Database rollback must
not be assumed safe; restore only from a tested backup under an incident plan.
