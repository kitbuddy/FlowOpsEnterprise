# ADR 0007: Docker Compose for local integration

- **Status:** Accepted for development and CI integration
- **Date:** 2026-12-17

## Context

Developers and CI need a repeatable stack containing the API, frontend,
database, Kafka, Redis, Keycloak and observability tools.

## Decision

Use Docker Compose as the local integration environment, with health checks,
named service discovery, persistent local database data, and optional
`realtime-test` / `performance` profiles.

## Alternatives

- Install every dependency on the host: lower container overhead but divergent
  versions and setup.
- Kubernetes locally: closer to a cluster but heavier for routine development.
- Test doubles only: faster but would not exercise the actual integrations.

## Consequences and limitations

- The same infrastructure services are available to developers and Compose
  integration CI.
- Profiles support an optional second API, Redis-enabled realtime tests and
  k6 runner without making every local command resource-heavy.
- Compose uses a default network and one-node local DB/Kafka topologies; it is
  not a production orchestrator, HA model or infrastructure-as-code solution.
- Named-volume deletion is destructive; only disposable local data may be
  removed after confirmation.
