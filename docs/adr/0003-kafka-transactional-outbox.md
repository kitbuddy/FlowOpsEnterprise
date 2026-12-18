# ADR 0003: Kafka events through a transactional outbox

- **Status:** Accepted for request lifecycle events
- **Date:** 2026-12-17

## Context

Request creation/decision must persist reliably and asynchronously notify
downstream processing without losing events when the API fails between a
database commit and a Kafka publish.

## Decision

Write the domain mutation and an outbox row in the same YugabyteDB transaction.
An independent publisher leases and publishes events to Kafka. A separate
consumer records processed event IDs and notifications transactionally,
commits offsets manually, retries transient failures and routes permanent or
exhausted failures to a dead-letter topic.

## Alternatives

- Dual write to database and Kafka: simpler code but has a data-loss/duplicate
  window.
- Synchronous Kafka transaction coupled to DB: no single atomic transaction
  spans these systems; adds latency without eliminating the distributed
  consistency problem.
- Polling the DB directly as a queue: avoids a broker but couples consumers to
  the primary store and lacks Kafka fan-out/replay semantics.

## Consequences and limitations

- DB mutation and event intent are atomic; publication is at-least-once.
- Leases and `FOR UPDATE SKIP LOCKED` permit concurrent publisher workers.
- Event IDs support idempotent downstream persistence; this is not exactly-once
  delivery and API create idempotency keys are absent.
- Retries and DLQ protect processing progress, but operational replay,
  retention, poison-message alerts and DLQ ownership still need definition.
- Local Kafka is a single broker; HA, quotas, partition planning and recovery
  are future work. The consumer is a separate process, not part of API startup.
