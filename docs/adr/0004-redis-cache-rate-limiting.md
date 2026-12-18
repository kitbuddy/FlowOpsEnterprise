# ADR 0004: Redis for cache and distributed rate limiting

- **Status:** Accepted for the current local application
- **Date:** 2026-12-17

## Context

Request-list reads benefit from reuse, while API request admission must be
consistent across multiple API instances.

## Decision

Use Redis for query-scoped Cache-Aside list results and an atomic Lua-backed
token bucket shared by API instances. Invalidate cache generations after
successful mutations. Rate limiting uses a configurable fail-open or
fail-closed mode.

## Alternatives

- In-process cache/limiter: simple, but inconsistent across API replicas and
  lost on restart.
- Database-only reads and limiter: fewer services, but higher DB load and
  difficult atomic distributed quota enforcement.
- Managed in-memory cache: potential cloud option, but not part of current
  local implementation.

## Consequences and limitations

- Redis cache failure can fall back to YugabyteDB; Redis outage may increase
  database load.
- Generation-based keys prevent stale concurrent reads from repopulating a
  cache generation after mutation invalidation.
- Distributed limiter returns 429 and `Retry-After`; the default is 100
  requests per minute per client IP.
- Fail-open improves availability but relaxes admission control during Redis
  outage; fail-closed can reject legitimate requests with 503. Production
  policy and trusted proxy/client-IP configuration require review.
- Step 24 measured a single-workflow delta of one hit and three misses, too
  small for a meaningful cache ratio; no performance benefit is claimed.
