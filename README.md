# FlowOps Enterprise

FlowOps Enterprise is a local-development monorepo with an Angular frontend, a
Node.js/TypeScript API, and a Docker Compose environment for shared
infrastructure.

## Architecture, operations, and readiness

The comprehensive architecture review, implemented-versus-proposed diagrams,
and system boundaries are in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).
The current production-readiness gaps and release gates are in
[`docs/PRODUCTION_READINESS.md`](docs/PRODUCTION_READINESS.md). Use the
[`operations runbook`](docs/OPERATIONS_RUNBOOK.md) for safe diagnostics and
the [`release strategy`](docs/RELEASE_STRATEGY.md) for branch, QA/staging,
approval, rollback, and post-deployment recommendations. The
[`senior-level interview Q&A`](docs/INTERVIEW_QA.md) and
[`architecture decision records`](docs/adr/README.md) explain implementation
choices and verified troubleshooting history.

The repository is **not declared production-ready**: it has local Compose
validation and passing CI, but no verified production HA, backup/restore,
protected deployment, alert routing, or unconstrained capacity evidence. AWS
components in the architecture documentation are proposed only; no AWS
resources have been provisioned.

## Architecture

```text
Browser ── Angular app (:4200) ── HTTP ── API (:3000)
                                              │
                         ├── Kafka (:9092) ── Consumer
                         ├── Redis (:6379)
                         ├── YugabyteDB (:5433)
                         └── OTLP traces ── Jaeger (:4317/:4318)
Angular ◀── authenticated Socket.IO ◀── API instances ── Redis adapter
```

The Angular app provides a Request Management dashboard backed by the request
API. The API handles requests through a controller/service/repository stack
backed by YugabyteDB and uses a transactional outbox to publish request
lifecycle events to Kafka. Redis is available in Compose for future application
features.

OpenTelemetry traces connect incoming HTTP requests to outbox publication,
Kafka consumption, and notification persistence. PostgreSQL and Redis client
operations are automatically instrumented. The API accepts a valid
`X-Correlation-ID` request header or generates one, returns it in the response,
and propagates it through the transactional outbox and Kafka headers.

The Angular dashboard uses Keycloak OIDC authorization-code flow with PKCE.
Every request-management REST operation requires a Keycloak access token
validated against JWKS, issuer, `flowops-api` audience, RS256 signature, and
expiration. The API authorizes the `EMPLOYEE`, `APPROVER`, and `ADMIN` realm
roles. Employees create and view only their own requests; approvers view all
requests and decide pending requests; administrators can perform every request
operation and access metrics. Request ownership is derived from the validated
token subject, not a client-supplied field.

Socket.IO authenticates each handshake with the same JWT verification and role
claims. Employees receive updates only for requests they own, while approvers
and administrators receive request updates across the workflow. API instances
use the Socket.IO Redis adapter to fan out changes only after the YugabyteDB
transaction commits. The dashboard reloads its current page after every
connection or reconnection and ignores duplicate or stale updates.

## Run the full stack

Requirements: Docker with the Compose plugin.

Initialize generated local-only secrets, start the services, apply database
migrations, then provision local role accounts:

```sh
sh scripts/init-local-development.sh
docker compose up --build -d
docker compose exec api node dist/migrations/run.js
sh scripts/provision-keycloak-test-users.sh
```

The generated Keycloak bootstrap, EMPLOYEE, APPROVER, ADMIN, Grafana, and
Prometheus scrape credentials are stored only in ignored local files (`.env`
and `.secrets/`). Their values are not checked into the repository or included
in this documentation. Treat the local files as secrets; do not copy them into
logs, tickets, or source control. The role users can be recreated or rotated by
updating the ignored `.env` values and rerunning the provisioning script.
The provisioning script also fills Keycloak's required local user-profile
attributes; rerun it after upgrading if older local test accounts cannot
complete authentication.

Open the frontend at [http://localhost:4200](http://localhost:4200). The API is
available at [http://localhost:3000](http://localhost:3000), with
`/health`, `/health/live`, and `/health/ready` routes. Kafka is published at
`localhost:9094` for host clients and is available to Compose services at
`kafka:9092`. Redis and YugabyteDB are published at ports `6379` and `5433`;
the YugabyteDB admin UI is at `localhost:7001`.
Jaeger’s trace UI is at [http://localhost:16686](http://localhost:16686);
OTLP gRPC and HTTP ingestion are exposed on ports `4317` and `4318`.
The development Keycloak realm is at [http://localhost:8080](http://localhost:8080).
The local role test usernames are configured in the ignored `.env` file; their
generated credentials are not documented or checked in. The realm uses
development-mode HTTP and is not suitable for production.

`POST /api/requests` accepts a JSON body containing a non-empty `title` and
optional string or null `description`; `created_by` is not accepted. The API
sets it from the authenticated Keycloak subject. Successful requests return
`201 Created` with the database-generated request ID and `PENDING` status.
`GET /api/requests` lists requests with pagination
metadata (`totalRecords`, `totalPages`, `page`, and `pageSize`). It supports
`page` (default `1`), `pageSize` (default `20`, maximum `100`), `status`
(`PENDING`, `APPROVED`, or `REJECTED`), `search` (case-insensitive title
substring), and `sortOrder` (`asc` or `desc`, default `desc`) for creation-date
sorting. Employees are always scoped to their JWT subject; the API does not
accept an owner filter from clients.
`PATCH /api/requests/:id/status` accepts `{ "status": "APPROVED" }` or
`{ "status": "REJECTED" }`; only APPROVER and ADMIN can call it, and only
requests currently in `PENDING` can transition. Missing IDs return `404`,
invalid IDs or decisions return `400`, and attempts to transition an
already-decided request return `409`. Protected operations return `401` for
missing/invalid tokens and `403` for missing roles.

Request creation and status transitions atomically persist their event to
`outbox_events`. The backend publisher delivers `REQUEST_CREATED`,
`REQUEST_APPROVED`, and `REQUEST_REJECTED` to Kafka topic
`flowops.request-events`, keyed by request ID. Each message contains a unique
outbox event ID. Failed deliveries are retried with exponential backoff; the
outbox is at-least-once, so consumers should deduplicate using the event ID.

A separate backend consumer process in Compose uses consumer group
`flowops-request-notifications-v1`. It records each event in `processed_events`
and creates its notification in one database transaction before committing its
Kafka offset. Replayed events are deduplicated by event ID. The consumer
processes one partition at a time to preserve event ordering. Transient
processing failures receive up to three retries with exponential backoff; after
the retries are exhausted, or for permanently invalid messages, the original
event and failure metadata are published to `flowops.request-events.dlq`.
Offsets are committed only after successful processing or acknowledged DLQ
publication. The base retry delay is configured by `KAFKA_RETRY_BASE_MS`
(default `250` ms), and the DLQ topic by `KAFKA_DLQ_TOPIC` (default
`flowops.request-events.dlq`). The consumer can be restarted independently with
`docker compose restart consumer`.

The API uses Redis as a best-effort Cache-Aside layer for `GET /api/requests`.
Cache entries are scoped by pagination, status, search, and sort order, expire
after `REQUEST_LIST_CACHE_TTL_SECONDS` (default `60`), and are invalidated after
successful request creation or status transitions. A generation-based namespace
prevents concurrent reads from repopulating a cache invalidated during a
database query. When Redis is unavailable, the API reads directly from
YugabyteDB.

The REST contract is published as OpenAPI 3.1 at
`http://localhost:3000/api-docs/openapi.json`, with interactive Swagger UI at
`http://localhost:3000/api-docs`. REST request inputs and JSON responses are
validated against the contract. Use Swagger UI's **Authorize** control with a
valid Keycloak access token; the specification contains no credentials.
`/health`, `/health/live`, `/health/ready`, the OpenAPI document, and Swagger UI
are public for health checks and discovery. `/metrics` requires either an
ADMIN JWT or the private Prometheus scrape token mounted into the API and
Prometheus containers from `.secrets/metrics-token`.

All `/api` endpoints also use a Redis-backed Token Bucket limiter, atomically
enforced by a Redis Lua script and keyed by client IP across API instances. The
default capacity is 100 requests per minute. Excess requests return `429` with
a `Retry-After` header. `API_RATE_LIMIT_PER_MINUTE` changes the bucket capacity;
`API_RATE_LIMIT_FAILURE_MODE` accepts `open` (default, allow requests if Redis
is unavailable) or `closed` (return `503` until Redis recovers).

YugabyteDB read operations use a reusable circuit breaker with `CLOSED`,
`OPEN`, and `HALF_OPEN` states. When the database is unavailable, the breaker
opens after `DB_CIRCUIT_FAILURE_THRESHOLD` consecutive failures (default `5`),
times out reads after `DB_CIRCUIT_EXECUTION_TIMEOUT_MS` (default `3000` ms),
and permits a recovery probe after `DB_CIRCUIT_RECOVERY_INTERVAL_MS` (default
`30000` ms). Reads that require YugabyteDB return `503` with `Retry-After` while
the circuit is open; valid Redis-cached request lists can still be served.

Apply database changes before starting the API with
`npm --prefix backend run migrate` or, after the stack is up,
`docker compose exec api node dist/migrations/run.js`. The API image contains only
production dependencies and Node.js, so migrations run from compiled output.
This applies all pending requests, outbox, notification, and tracing migrations.

Stop the services with `docker compose down`. To also remove persisted
YugabyteDB data, run `docker compose down -v`.

## Run apps without Docker

Requirements: Node.js 20.19 or newer (or Node.js 22.12 or newer) and npm.

```sh
npm --prefix backend install
npm --prefix frontend install
npm run dev:api
```

In another terminal:

```sh
npm run dev:web
```

The API and frontend are available at ports 3000 and 4200 respectively.
The API pool reads `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, and `PGDATABASE`,
plus optional pool settings `PGPOOL_MAX`, `PG_IDLE_TIMEOUT_MS`, and
`PG_CONNECTION_TIMEOUT_MS`. The defaults target the Compose service at
`yugabyte:5433`; when running the API directly on the host, set `PGHOST=localhost`.
Redis uses `REDIS_URL` (Compose default `redis://redis:6379`).
`REQUEST_LIST_CACHE_TTL_SECONDS` controls request-list cache expiry.
Rate limiting is configured with `API_RATE_LIMIT_PER_MINUTE` and
`API_RATE_LIMIT_FAILURE_MODE` (`open` or `closed`).
Database read circuit behavior is configurable with
`DB_CIRCUIT_FAILURE_THRESHOLD`, `DB_CIRCUIT_EXECUTION_TIMEOUT_MS`, and
`DB_CIRCUIT_RECOVERY_INTERVAL_MS`.
Tracing exporters use `OTEL_EXPORTER_OTLP_ENDPOINT` (Compose default
`http://jaeger:4318`) and `OTEL_SERVICE_NAME` (separately set for API and
consumer). Outbox trace context is stored with each event so asynchronous
publication remains a child of the originating request trace.
Socket token verification uses `SOCKET_AUTH_ISSUER`,
`SOCKET_AUTH_AUDIENCE`, and `SOCKET_AUTH_JWKS_URL`. Compose configures issuer
`http://localhost:8080/realms/flowops`, audience `flowops-api`, and an internal
Docker JWKS URL. The Angular client ID is `flowops-angular`.

Prometheus scrapes API metrics at `http://localhost:3000/metrics` using its
private Compose secret and is
available at `http://localhost:9090`. Grafana is available at
`http://localhost:3001` (the generated local admin password is kept in ignored
`.env`) with the provisioned **FlowOps Enterprise Overview** dashboard. Metrics include HTTP
request totals, latency and server errors, Kafka consumer lag, request-list
cache hits/misses, rate-limit decisions, and circuit-breaker state.
`/health/live` reports process liveness independently; `/health/ready` returns
503 when YugabyteDB is unavailable and reports Redis as degraded without
blocking readiness because Redis is optional for API reads.

## Performance and load testing

Grafana k6 scenarios are in `performance/k6` and run as a one-off container
against the local Compose API. Initialize local credentials, start Compose,
apply migrations, and provision the Keycloak test roles using the setup steps
above. Then run the 1-VU smoke and 10-VU baseline in order:

```sh
docker compose --profile performance run --rm -e K6_VUS=1 -e K6_ITERATIONS_PER_VU=1 k6 run /performance/workflow.js
docker compose --profile performance run --rm -e K6_VUS=10 -e K6_ITERATIONS_PER_VU=1 k6 run /performance/workflow.js
```

The authenticated workflow covers request listing, creation, approval/rejection,
filtering/search, and repeated/unique cache-query candidates. It records
`429` separately and preserves the configured Redis token-bucket limiter.
Load profiles up to 200 VUs are manual and must be increased gradually after
checking host resources and service health. See
[`docs/PERFORMANCE_TESTING.md`](docs/PERFORMANCE_TESTING.md) for scenario
configuration, a bounded rate-limit test, observability queries, constraints,
and how to record actual results. Local measurements are not production
capacity claims.

Kafka uses `KAFKA_BROKERS` (default `kafka:9092`) and
`KAFKA_REQUESTS_TOPIC` (default `flowops.request-events`). Outbox polling and
retry behavior can be tuned with `OUTBOX_POLL_INTERVAL_MS`,
`OUTBOX_BATCH_SIZE`, `OUTBOX_LEASE_MS`, `OUTBOX_RETRY_BASE_MS`, and
`OUTBOX_RETRY_MAX_MS`.
Infrastructure services can be started separately with
`docker compose up kafka redis yugabyte`.

## Database migrations

Versioned YugabyteDB SQL migrations live in `backend/migrations` and are
tracked in the `schema_migrations` table. With YugabyteDB available and
PostgreSQL connection variables configured, apply pending migrations with:

```sh
npm --prefix backend run migrate
```

The API container is production-pruned and runs Node directly; apply its
compiled migrations with `docker compose exec api node dist/migrations/run.js`.
Migrations run in filename order and each migration is applied once. Apply migrations
before starting the consumer so its notification tables exist.

Run API tests with `npm --prefix backend test`.
Run frontend tests with `npm --prefix frontend test`.
The backend test suite includes OpenAPI contract checks for documented paths,
request validation, response schemas, correlation IDs, and rate-limit errors.
Run the Redis-backed two-instance Socket.IO integration tests with
`RUN_REALTIME_INTEGRATION_TESTS=1 npm --prefix backend test` while local Redis
is available.

To start a second API instance for local cross-instance verification, run
`docker compose --profile realtime-test up --build -d`. The secondary API is
published at `localhost:3002`; both instances share Redis, Keycloak, Kafka, and
YugabyteDB. Provision local test users after Keycloak is healthy with
`sh scripts/provision-keycloak-test-users.sh`.

## Continuous integration and delivery

GitHub Actions runs on pull requests and pushes to `develop`, `main`, and
`release/**`. The CI workflow uses `npm ci` against each application's
committed lockfile, dependency caching, ESLint (including Angular templates),
backend and frontend builds/tests, and production-dependency vulnerability
audits. Compose integration starts YugabyteDB, Redis, Kafka, Keycloak, Jaeger,
and two API instances; it validates Compose, applies migrations twice to check
repeatability, then runs the API contract/authentication suite and
Redis-backed authenticated realtime integration tests. CI builds backend and
frontend Docker images only after validation succeeds and scans both images
for fixable HIGH and CRITICAL vulnerabilities. Images are not pushed or
deployed by this pipeline. SARIF findings are uploaded when GitHub code
scanning is available; the scan steps remain required regardless of SARIF
upload availability.

The pull-request dependency review rejects newly introduced HIGH or CRITICAL
vulnerabilities. CI integration creates disposable development credentials
inside the runner; do not put production credentials in workflow files.
Configure secrets only in GitHub Environments for future protected
deployments. The reusable `Reusable deployment handoff` workflow validates
an image tag, target, and protected GitHub environment but deliberately does
not access AWS or deploy. For a future EKS deployment, prefer GitHub OIDC
federation to AWS rather than long-lived AWS access keys.

### Recommended branch protection

For `main`, `develop`, and `release/**`, require pull requests, at least one
approval (two for release branches), dismissal of stale approvals, resolution
of review conversations, and these successful GitHub Actions status checks
before merging:

- `Backend`
- `Frontend`
- `Compose integration`
- `Dependency review`
- `Workflow validation`
- `Image build and scan`

Enable the setting that requires branches to be up to date before merging.
The deployment handoff is not a required check because deployments are not
implemented or enabled.

## Repository layout

```text
backend/      TypeScript HTTP API and container definition
  migrations/ Versioned YugabyteDB SQL migrations
frontend/     Angular single-page application and production Nginx container
compose.yaml  Local app and infrastructure services
```
# FlowOpsEnterprise
