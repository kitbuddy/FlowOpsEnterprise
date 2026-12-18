# ADR 0001: Angular SPA and Node.js/TypeScript API

- **Status:** Accepted for the current application
- **Date:** 2026-12-17

## Context

FlowOps needs a browser UI and a REST API with shared domain contracts and
automated tests. The repository is a JavaScript/TypeScript monorepo with
independent frontend and backend workspaces.

## Decision

Use Angular 21 for the SPA and Node.js/TypeScript with Express 4 for the API.
Keep framework/build dependencies on compatible Angular 21 versions and
preserve Express 4 until an explicit major migration is tested.

## Alternatives

- React/Vue plus a TypeScript service: viable, but would introduce a different
  frontend framework/tooling decision without a demonstrated requirement.
- A JVM/.NET/Go API: viable for other teams, but would split language/tooling
  across this repository.
- Server-rendered UI: could reduce SPA complexity, but does not match the
  existing browser OIDC and live-update design.

## Consequences and trade-offs

- TypeScript enables end-to-end typed implementation and npm-based tooling.
- Angular provides route guards, DI, forms and testing conventions; it adds
  framework and build-tool version coordination.
- Node supports shared JavaScript ecosystem code and Socket.IO, but the
  runtime remains event-loop-bound and needs resource/async lifecycle care.
- Express 5 changes query parsing behavior relevant to current validation:
  the malformed bracketed `search[value]` test returned 200 rather than 400.
  Express 4 is retained; major upgrades require compatibility tests.
- Angular 22 was not adopted: an automated mixed-major update caused peer
  dependency `ERESOLVE` during `npm ci`.
- The frontend currently has localhost API/socket defaults; environment
  configuration is required for cloud deployment.
