# ADR 0005: Socket.IO with Redis adapter

- **Status:** Accepted for authenticated request updates
- **Date:** 2026-12-17

## Context

The Angular UI needs low-latency request update notifications and API instances
must share events when a client is connected to a different process than the
mutation handler.

## Decision

Use Socket.IO with JWT-authenticated handshakes, server-assigned user/role
rooms and the Redis adapter for cross-instance fan-out. Clients reload
authoritative state after reconnect.

## Alternatives

- Polling REST: simpler operationally but adds repeated requests and latency.
- Server-Sent Events: one-way updates can suffice, but would require a
  different transport and multi-instance fan-out design.
- Raw WebSockets: lower-level protocol with more connection/reconnect and
  compatibility handling to implement.

## Consequences and limitations

- Socket.IO provides reconnection and event abstraction; Redis adapter shares
  events across instances.
- Authorization is based on verified token claims; the client UI does not
  decide rooms. Employee updates are owner-scoped.
- Events are transient notifications, not a durable event log; reconnect
  reloads state.
- Redis becomes a shared fan-out dependency. Production topology and socket
  scale/failure behavior are unverified.
- Test lifecycle matters: a rejected long-poll handshake could cause a delayed
  `ERR_HTTP_HEADERS_SENT`; the test now uses WebSocket for that rejected-auth
  case and awaits cleanup.
