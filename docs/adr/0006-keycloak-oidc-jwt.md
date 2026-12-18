# ADR 0006: Keycloak OIDC, PKCE and JWT validation

- **Status:** Accepted for authentication and authorization
- **Date:** 2026-12-17

## Context

The application requires browser sign-in, API identity, three role classes and
the same authorization boundary for HTTP and realtime connections.

## Decision

Use Keycloak as OIDC provider. Angular uses authorization code flow with PKCE.
The API and Socket.IO verifier validate RS256 signature via JWKS, issuer,
audience, expiration and subject, then enforce EMPLOYEE, APPROVER and ADMIN
permissions and ownership.

## Alternatives

- Self-managed username/password and session store: greater application
  ownership of credential security and lifecycle.
- Hosted identity provider: can reduce operations but is a future procurement/
  configuration decision.
- Opaque access tokens with introspection: central revocation checks add a
  network dependency and latency.

## Consequences and limitations

- Standards-based OIDC and JWKS avoid trusting client-provided identity.
- PKCE protects browser authorization-code exchange; server-side authorization
  remains authoritative.
- Key rotation and issuer/audience checks are explicit; non-local JWKS URLs
  require HTTPS.
- Local Compose Keycloak is development HTTP and uses local test identities.
  Production requires TLS, hardened clients, domain/redirect allowlists,
  secret lifecycle, audit retention and operational ownership.
- Direct-access grants are used only for local automated test identities and
  must not be presented as the browser login flow or production policy.
