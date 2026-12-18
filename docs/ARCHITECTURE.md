# FlowOps Enterprise Architecture

**Review date:** 2026-12-17
**Scope:** Current repository implementation and local Docker Compose deployment.
AWS and production deployment components below are proposals, not deployed
infrastructure.

## System overview

FlowOps is a TypeScript/Node.js REST API and a standalone Angular application.
The API persists request changes in YugabyteDB, writes corresponding event
records to a transactional outbox, and publishes them to Kafka. Redis provides
request-list caching, shared rate limiting, and Socket.IO adapter fan-out.
Keycloak issues OIDC tokens. Prometheus, Grafana, OpenTelemetry, Jaeger, and k6
provide local metrics, dashboards, traces, and performance tests.

```mermaid
flowchart LR
  Browser[Browser] -->|OIDC authorization code + PKCE| Keycloak
  Browser -->|Angular SPA| Web[Angular / Nginx]
  Web -->|JWT REST and Socket.IO| API1[Node.js API]
  Web -->|JWT REST and Socket.IO| API2[Optional API instance]
  API1 --> DB[(YugabyteDB)]
  API2 --> DB
  API1 --> Cache[(Redis)]
  API2 --> Cache
  API1 --> Outbox[Transactional outbox]
  API2 --> Outbox
  Outbox -->|at-least-once events| Kafka[(Kafka)]
  Kafka --> Consumer[Notification consumer]
  Consumer --> DB
  API1 <-->|Socket.IO Redis adapter| Cache
  API2 <-->|Socket.IO Redis adapter| Cache
  API1 -->|OTLP traces| Jaeger[Jaeger]
  Consumer -->|OTLP traces| Jaeger
  Prometheus[Prometheus] -->|scrape /metrics| API1
  Grafana[Grafana] --> Prometheus
  K6[k6 runner] -->|authenticated test traffic| API1
```

The local topology is defined in `compose.yaml`. The `api-secondary` and k6
services are profile-controlled. Docker Compose supplies its default
service-name network; it is not a custom production network. The database is a
single local YugabyteDB node with a persistent Compose volume. The local Kafka
broker and all local secrets/configuration are development conveniences, not
high-availability or production deployment evidence.

## Implemented components and boundaries

| Component | Implemented responsibility | Evidence / boundary |
|---|---|---|
| Angular | Standalone SPA, request listing/creation/decisions, OIDC authorization-code flow with PKCE, API token interceptor, route guard, role-aware controls, Socket.IO reconnect/update handling. | `frontend/src/app/app.config.ts`, `app.routes.ts`, `auth/`, `requests/`, `app.component.ts`. API and socket URLs currently use localhost defaults. |
| Node.js / TypeScript | Express REST API, OpenAPI 3.1/Swagger, request validation, auth/role middleware, health/readiness/metrics, publisher, socket server, database/repository services. | `backend/src/app.ts`, `backend/src/index.ts`, `backend/src/requests/`, `backend/src/auth/`. |
| YugabyteDB | PostgreSQL-compatible storage, migrations, pooled connections and transactional request/outbox/notification writes. | `backend/src/database/`, `backend/migrations/`; local Compose uses one node. |
| Kafka | Request lifecycle event topic and dead-letter topic. Publisher is outbox-driven; notification consumer uses manual offset management and retries. | `backend/src/outbox/`, `backend/src/consumer/`; consumer is a separate Compose service, not started by `backend/src/index.ts`. |
| Redis | Cache-Aside request lists, shared atomic token-bucket rate limit, and Socket.IO adapter pub/sub. | `backend/src/redis/`, `backend/src/requests/request-list.cache.ts`, `backend/src/rate-limit/`, `backend/src/realtime/`. Redis failure behavior is feature-specific and configurable for rate limiting. |
| Socket.IO | JWT-authenticated socket connections, role/user rooms, request update delivery, token-expiry disconnect, Redis cross-instance fan-out. | `backend/src/realtime/request-socket.server.ts`; the realtime integration workflow exercises two API instances. |
| Keycloak | Local OIDC issuer, browser login, JWT/JWKS validation, realm roles, and isolated local test identities. | `keycloak/`, `scripts/provision-keycloak-test-users.sh`; local development HTTP and test-user grant configuration are not production identity configuration. |
| Docker Compose | Repeatable local integration stack, health dependencies, data volume, test profiles and service wiring. | `compose.yaml`; not an orchestrator or a multi-AZ deployment. |
| GitHub Actions | PR/push validation, Compose integration, k6 smoke, image build/scan and a non-deploying reusable handoff. | `.github/workflows/ci.yml`, `.github/workflows/deploy-reusable.yml`. No image publishing or production deployment is implemented. |

### Request lifecycle

```mermaid
sequenceDiagram
  actor Employee
  participant SPA as Angular
  participant KC as Keycloak
  participant API as Express API
  participant Redis
  participant DB as YugabyteDB
  participant Publisher as Outbox publisher
  participant Kafka
  participant Worker as Notification consumer
  participant Socket as Socket.IO

  Employee->>SPA: Create request
  SPA->>KC: OIDC authorization code + PKCE
  KC-->>SPA: Access token
  SPA->>API: POST /api/requests + Bearer JWT
  API->>API: Verify JWT, role, schema, rate limit
  API->>DB: Transaction: insert request + outbox event
  DB-->>API: Commit
  API-->>SPA: 201 + request
  Publisher->>DB: Lease pending outbox rows
  Publisher->>Kafka: Publish event (key=request ID, event ID)
  Kafka-->>Publisher: Acknowledge
  Publisher->>DB: Mark delivered
  Kafka->>Worker: Deliver event
  Worker->>DB: Transaction: dedupe event + persist notification
  Worker->>Kafka: Commit offset after persistence
  API->>Socket: Emit after successful database operation
  Socket-->>SPA: Authorized request.updated event
```

The request/outbox database write is atomic. Kafka publication is asynchronous
and at-least-once; there is no distributed transaction spanning YugabyteDB and
Kafka. Consumers deduplicate event IDs. Do not describe this as exactly-once
delivery.

### Authentication and authorization

```mermaid
sequenceDiagram
  actor User
  participant SPA as Angular SPA
  participant KC as Keycloak OIDC
  participant API as REST / Socket.IO
  participant JWKS as Keycloak JWKS

  User->>SPA: Open protected route
  SPA->>KC: Authorization Code + PKCE
  KC-->>SPA: Access token
  SPA->>API: HTTPS request / socket handshake with token
  API->>JWKS: Resolve signing keys
  JWKS-->>API: Public key set
  API->>API: Validate RS256, issuer, audience, expiry, subject
  API->>API: Enforce role and request ownership
  API-->>SPA: 401 / 403 / authorized response
```

The backend validates the JWT signature, issuer, audience, expiration, and
subject using JWKS; non-local JWKS URLs require HTTPS. The Angular client uses
OIDC authorization code with PKCE. API authorization is enforced server-side:
EMPLOYEE ownership is derived from the validated token subject; APPROVER and
ADMIN capabilities are role-gated. Route guards and UI controls are usability
features, not security boundaries. Liveness/readiness and API documentation
discovery are public; metrics require ADMIN authorization or the private
Prometheus scrape token.

### Kafka event processing

```mermaid
flowchart TD
  Write[Request mutation] --> Tx[DB transaction writes request + outbox]
  Tx --> Poll[Publisher leases outbox batch]
  Poll --> Send{Kafka publish acknowledged?}
  Send -->|yes| Delivered[Mark outbox delivered]
  Send -->|no| Retry[Reschedule with capped exponential backoff]
  Retry --> Poll
  Kafka[(Kafka request-events)] --> Consume[Consumer handles one partition at a time]
  Consume --> Dedup{processed event ID exists?}
  Dedup -->|yes| Offset[Commit offset]
  Dedup -->|no| Persist[Transaction: processed event + notification]
  Persist --> Offset
  Consume --> Failure{Permanent or retry budget exhausted?}
  Failure -->|no| Backoff[Exponential retry]
  Backoff --> Consume
  Failure -->|yes| DLQ[Publish original event + failure metadata to DLQ]
  DLQ -->|acknowledged| Offset
```

Outbox claims use leases and `FOR UPDATE SKIP LOCKED`. The consumer uses manual
offset commits and only commits after successful persistence or acknowledged
DLQ publication. These mechanisms provide recoverable at-least-once processing
and database idempotency. API-level idempotency keys for repeated create
requests are not implemented. The consumer is launched as a separate Compose
process; its source capability should not be confused with API-process startup.

### Request-list caching and rate limiting

```mermaid
flowchart LR
  Client --> API[Authenticated /api request]
  API --> Limiter{Redis Lua token bucket}
  Limiter -->|over capacity| R429[429 + Retry-After]
  Limiter -->|admitted| Fingerprint[Query fingerprint + generation]
  Fingerprint --> Cache{Redis cache lookup}
  Cache -->|hit| Response[Return validated response]
  Cache -->|miss or Redis read failure| DB[(YugabyteDB)]
  DB --> CacheWrite[Populate cache if generation unchanged]
  CacheWrite --> Response
  Mutation[Successful create or decision] --> Gen[Advance generation / invalidate]
  Gen --> Cache
```

Cache keys include relevant list parameters; entries use a configurable TTL.
Generation-aware invalidation prevents a concurrent stale database query from
repopulating an invalidated namespace. Cache reads fall back to the database
when Redis is unavailable. Redis-backed rate limiting is atomic across API
instances; its Redis failure mode can be configured open or closed. The
database read circuit breaker is separate from the Redis cache and rate limiter.

### Real-time communication

```mermaid
sequenceDiagram
  participant SPA as Angular
  participant API1 as API instance A
  participant Redis
  participant API2 as API instance B
  participant DB as YugabyteDB

  SPA->>API1: Socket.IO handshake + JWT
  API1->>API1: Verify token, roles, origin
  API1-->>SPA: Join authorized user/role room
  API2->>DB: Commit request mutation
  API2->>Redis: Publish Socket.IO adapter event
  Redis-->>API1: Fan out event
  API1-->>SPA: request.updated to authorized room
  SPA->>API1: Reconnect after disconnect
  API1-->>SPA: Reconnected; client reloads current page
```

Socket events are authorized by server-derived user/role rooms. The client
reloads after reconnection and handles duplicate/stale updates conservatively;
the socket notification is not a durable event log.

### Observability architecture

```mermaid
flowchart LR
  k6[k6: generates authenticated load] --> API[API and consumer]
  API -->|Prometheus metrics endpoint| Prom[Prometheus scrape]
  Prom -->|PromQL datasource| Grafana[Grafana dashboard / alerting]
  API -->|OTel instrumentation + OTLP HTTP| Jaeger[Jaeger trace storage / UI]
  Consumer -->|OTel instrumentation + OTLP HTTP| Jaeger
  API -->|trace context in response / logs| Operator[Operator correlation]
  Grafana -->|latency, errors, cache, limiter, lag, breaker| Operator
  Jaeger -->|trace spans| Operator
```

OpenTelemetry instruments HTTP, Express, PostgreSQL and Redis and propagates
trace context through request/outbox/Kafka metadata where configured. Prometheus
scrapes application metrics; Grafana provisions Prometheus and the FlowOps
dashboard. k6 generates test traffic and summarizes latency, throughput,
checks, errors and rate-limit responses. Jaeger provides trace exploration.
These tools are separate: k6 is not a metrics store, Prometheus is not a trace
backend, and Grafana dashboards do not by themselves guarantee alert delivery.

The current metrics include HTTP request totals/duration/errors, cache
outcomes, rate-limit decisions, circuit-breaker state, Kafka consumer lag and
process metrics. A dedicated database-query latency histogram and host/container
resource metrics are not currently exported to Prometheus; Docker stats and
sampled Jaeger spans provide limited alternatives.

## Proposed future AWS architecture (not implemented)

```mermaid
flowchart LR
  User[Users] --> CF[CloudFront]
  CF --> S3[S3 static Angular assets]
  CF --> ALB[Application Load Balancer]
  ALB --> EKS[Amazon EKS services]
  EKS --> YB[YugabyteDB managed / supported deployment]
  EKS --> MSK[Amazon MSK]
  EKS --> Redis[ElastiCache]
  TF[Terraform] -. provisions .-> CF
  TF -. provisions .-> ALB
  TF -. provisions .-> EKS
  TF -. provisions .-> YB
  TF -. provisions .-> MSK
  TF -. provisions .-> Redis
  HPA[HPA: CPU / memory] -. scales .-> EKS
  KEDA[KEDA: Kafka lag] -. scales consumers .-> EKS
  Karpenter[Karpenter: node capacity] -. scales .-> EKS
```

S3/CloudFront, ALB, EKS, MSK, ElastiCache, Terraform, HPA, KEDA and Karpenter
are future design options only. YugabyteDB is used locally through Compose;
the supported managed/cloud topology, backup/restore, networking, identity,
secrets, autoscaling, deployment manifests, and operational SLOs require
separate design and validation. No AWS resources have been provisioned.

## Source map

- Backend startup and shutdown: `backend/src/index.ts`
- HTTP routes, public health/docs, auth and rate limit wiring: `backend/src/app.ts`
- JWT verification and RBAC: `backend/src/auth/`
- Request repository, transactions and outbox: `backend/src/requests/`
- Outbox publisher and Kafka event producer: `backend/src/outbox/`
- Consumer and notification persistence: `backend/src/consumer/`
- Redis cache/rate limiter/circuit breaker/socket adapter: `backend/src/requests/`, `backend/src/rate-limit/`, `backend/src/database/`, `backend/src/realtime/`
- Frontend auth/routing/API/realtime: `frontend/src/app/`
- Local topology and observability provisioning: `compose.yaml`, `monitoring/`
- CI and deployment handoff: `.github/workflows/`
