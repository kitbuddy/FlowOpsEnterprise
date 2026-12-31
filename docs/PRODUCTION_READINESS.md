# Production Readiness Assessment

**Assessment date:** 2026-12-17
**Conclusion:** FlowOps has useful production-oriented controls and passing
local/hosted validation, but it is **not demonstrated production-ready**.
The repository implements application behavior and CI checks; it does not
provide a deployed production environment, HA evidence, SLOs, backup/restore
proof, incident operations, or a production deployment pipeline.

## Readiness matrix

| Area | Current evidence | Assessment and remaining work |
|---|---|---|
| Scalability and high availability | Compose can run two API instances for realtime integration; shared Redis and database are used. | Local multi-process correctness is tested, but Compose uses one YugabyteDB node and one Kafka broker. No multi-AZ topology, capacity test, failover exercise, or SLO evidence. |
| Transactional outbox | Request mutations and outbox records are written in one YugabyteDB transaction; publisher leases rows and retries delivery. | Strong recovery pattern, but delivery is at-least-once, not exactly-once. Define retention, cleanup, backlog alerts, lease recovery tests and operational replay procedures. |
| Consumer idempotency / retries / DLQ | Notification and `processed_events` persistence are transactional; event IDs deduplicate repeats. Consumer retries transient failures and routes permanent/exhausted events to a DLQ before committing offsets. | Consumer runs as a separate Compose process. Automate DLQ alerting, inspection/replay governance, retention, poison-message runbooks and failure/restore tests. No API idempotency-key support for duplicate creates. |
| Distributed rate limiting | Redis Lua token bucket is shared across API instances; 429 carries `Retry-After`; store failure behavior is configurable. | Default is 100 requests/minute per client IP. Proxy/load-balancer client-IP trust and production quota policy need explicit review. Open mode may allow traffic during Redis outage; closed mode can cause 503s. |
| Circuit breaker | Database read path has failure threshold, execution timeout, open/half-open recovery, and retry hints. Cached results may remain available. | Local behavior is tested; tune against production latency/error budgets. Confirm write paths, breaker metrics/alerts and recovery behavior in a representative environment. |
| Database pooling and transactions | `pg` Pool defaults to max 10, configurable timeouts; request mutations use transactions; serialization failures retry up to three times. | Pool sizing must be budgeted across replicas, consumers and DB connection limits. Add saturation metrics/alerts, load/soak tests, restore verification and migration compatibility practices. |
| Cache and invalidation | Query-scoped Cache-Aside, TTL, mutation invalidation and generation checks; Redis read failure falls back to DB. | No cache latency/ratio benchmark with adequate samples. Redis is a performance dependency; measure DB fallback load and avoid stale data after multi-writer/failover conditions. |
| Authentication, authorization and secrets | OIDC PKCE in Angular; API validates JWKS, issuer, audience, signature, expiration and subject; RBAC and ownership enforced in API. Compose secrets are local/ignored; CI uses ephemeral test secrets. | Local Keycloak is development HTTP and test identities are not production config. Production needs TLS, hardened IdP/client settings, managed secret rotation, audit policy, token/session policy and a reviewed proxy trust model. |
| Graceful shutdown and cleanup | SIGINT/SIGTERM handler closes Socket.IO, stops publisher/lag collector, closes DB/Redis and telemetry. | Shutdown does not explicitly call `server.close()` despite logging HTTP closure. Consumer lifecycle is separately managed and not in API startup handler. Fix and test bounded drain of HTTP, outbox leases, consumer work and telemetry before production. |
| Health, readiness and recovery | Public liveness/readiness endpoints; readiness probes YugabyteDB. Redis is reported degraded based on client state and does not block readiness. Compose healthchecks gate services. | Readiness does not actively probe Redis. Decide readiness semantics per feature and deployment; test dependency outages and restart/recovery behavior under orchestration. |
| Monitoring and alerting | Prometheus metrics, Grafana dashboard provisioning, OpenTelemetry instrumentation/OTLP, Jaeger, Docker stats. | No verified production alert routing/on-call, SLOs, database latency histogram, host metrics or alert-response ownership. Define these before launch and test notifications. |
| CI/CD and release safety | PR/push CI runs package checks, Compose integration, k6 smoke, image builds and Trivy scans; reusable deployment workflow is a validation handoff only. | No artifact publishing, immutable registry promotion, QA/staging deployment, protected production Environment approval, rollback automation or non-destructive post-deploy check workflow. |
| Performance evidence | Local k6 smoke/baseline and 50-VU load run are recorded; CI has one authenticated smoke. | 100/200 VUs are configured but unrun. 50 VUs saturated the configured limiter. P99 and throughput are not recorded in the verified result summary. Results are not production capacity claims. |
| Disaster recovery | Compose database volume persists local data. | No production backup, point-in-time recovery, restore test, RPO/RTO, cross-region recovery or Kafka/Redis recovery plan is evidenced. |
| API compatibility and migrations | OpenAPI contract tests, request/response validation and versioned migrations exist. | Define backward-compatible rollout/rollback policy, expand-contract migrations and support window; tests do not establish compatibility with every external consumer. |

## Required gates before production

1. Select and document production SLOs, RPO/RTO, capacity targets and
   operational ownership.
2. Deploy only to isolated QA/staging first; verify authentication, role
   isolation, migrations, Kafka delivery/DLQ, cache behavior, rate limits and
   cross-instance sockets there.
3. Implement secure deployment artifacts and protected-environment approvals;
   promote the same immutable image digest between environments.
4. Prove database backup/restore and migration rollback/forward compatibility.
5. Repair and test graceful HTTP server shutdown; define consumer drain and
   restart behavior.
6. Add alert routing and runbooks for API 5xx/latency, DB pool saturation,
   outbox age/backlog, consumer lag/DLQ volume, Redis availability, limiter
   rejections, circuit-breaker state, and certificate/token issues.
7. Perform paced, authorized, non-production load/soak/failover tests. The
   current local limiter saturation must be addressed by policy-aware test
   design, not by disabling security controls.
8. Review production Keycloak, TLS, trusted proxy/client-IP, secrets rotation,
   least privilege, audit retention and data privacy.

## Performance evidence boundary

See [`PERFORMANCE_TESTING.md`](PERFORMANCE_TESTING.md) for the full local
measurements. The final smoke had 1 VU, one workflow and six API requests with
API P95 17.93 ms, no unexpected/business errors and no 429s. The 10-VU
baseline completed 10 workflows / 60 API requests with API P95 100.96 ms, no
unexpected/business errors and no 429s. The 50-VU burst observed API P95
235.64 ms and 50 `429`s among 134 API requests (37.31%); it did not complete
the workflows. The configured shared 100-per-minute per-IP token bucket was
the first demonstrated constraint. It does not show the application’s maximum
capacity.

P99 and throughput were not recorded in the verified run summary. Unexpected
HTTP/business errors were zero in the reported runs; rate-limit responses are
reported separately by the tests and must not be hidden inside a generic error
number. A one-workflow Redis counter delta was one hit and three misses; this
is too small for a meaningful cache-hit ratio. Post-load Kafka lag was zero
for partition 0 at the observation time. No DB P95 is reported from two spans.
The 100-VU and 200-VU scenarios are configured but were not executed.

## Risk register

| Priority | Risk | Mitigation / exit evidence |
|---|---|---|
| P0 | Production deployment, HA and recovery mechanisms are not implemented or verified. | Implement protected deployment and infrastructure-as-code, then pass environment-specific DR/failover tests. |
| P0 | Shutdown does not explicitly close the HTTP listener. | Add awaited `server.close()` with bounded drain and integration tests covering active requests and SIGTERM. |
| P1 | Single-node local infrastructure masks production failure modes. | Test supported multi-node DB/Kafka/Redis topology in isolated staging. |
| P1 | Load result is dominated by existing rate limiting; no 100/200 VU evidence. | Agree on authorized target quota and paced arrival profile; measure while preserving auth and limiter. |
| P1 | No proven backups, alert delivery, RPO/RTO, or on-call process. | Implement and rehearse operational controls before release approval. |
| P2 | Cache and DB resource observability is incomplete. | Add DB pool/query and resource telemetry with cardinality-safe labels and alerts. |
| P2 | API endpoint configuration in frontend defaults to localhost. | Externalize environment-specific API/socket origins and test production bundles. |
| P2 | Backend container uses the moving `node:22-alpine` tag. | The runtime build upgrades OS packages and CI scans the built image, but production release images should be pinned by digest and promoted immutably. |

Passing CI is evidence that the checked pipeline passed for that commit; it is
not evidence that the application meets production availability, security,
scale, or recovery objectives.
