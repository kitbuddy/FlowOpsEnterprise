# ADR 0002: YugabyteDB as the relational data store

- **Status:** Accepted for the current application
- **Date:** 2026-12-17

## Context

Requests, outbox events, processed event IDs and notifications require
relational integrity and transactions. The repository uses PostgreSQL client
libraries and SQL migrations.

## Decision

Use YugabyteDB's PostgreSQL-compatible interface, accessed through `pg` Pool.
The local Compose service listens on port 5433; request and outbox writes share
a transaction. Migrations are versioned and tracked.

## Alternatives

- PostgreSQL: mature relational system and direct fit for the driver; would not
  provide YugabyteDB's distributed SQL option.
- CockroachDB or another distributed SQL database: similar scale-out goals,
  but requires a separate compatibility and operational assessment.
- Document/key-value database: would require redesigning relational
  transactions, query patterns and migrations.

## Consequences and limitations

- Existing SQL/driver patterns support transactions, pooling and migrations.
- Serialization failure code `40001` is retried up to three times in relevant
  repository operations.
- Pool defaults to max 10 and must be budgeted across all replicas/consumers.
- Local Compose is a single node; it proves neither distributed availability
  nor production sizing.
- Backup/restore, connection saturation, migration promotion and production
  topology are not verified; no database latency histogram is currently
  exported to Prometheus.
