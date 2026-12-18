# Architecture Decision Records

These records describe decisions reflected in the current repository. Each
record distinguishes the local implementation from future production/cloud
work. ADRs are not evidence that a production deployment has been completed.

| ADR | Decision |
|---|---|
| [0001](0001-angular-node-typescript.md) | Angular SPA and Node.js/TypeScript API |
| [0002](0002-yugabytedb.md) | YugabyteDB as PostgreSQL-compatible relational store |
| [0003](0003-kafka-transactional-outbox.md) | Kafka events through a transactional outbox |
| [0004](0004-redis-cache-rate-limiting.md) | Redis for caching and distributed rate limiting |
| [0005](0005-socketio-redis-adapter.md) | Socket.IO with Redis adapter |
| [0006](0006-keycloak-oidc-jwt.md) | Keycloak OIDC, PKCE and JWT validation |
| [0007](0007-docker-compose.md) | Docker Compose for local integration |
| [0008](0008-github-actions.md) | GitHub Actions CI and non-deploying handoff |
| [0009](0009-observability-and-k6.md) | Prometheus, Grafana, OpenTelemetry, Jaeger and k6 |
