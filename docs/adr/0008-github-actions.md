# ADR 0008: GitHub Actions for CI and deployment handoff

- **Status:** Accepted for repository CI; deployment remains unimplemented
- **Date:** 2026-12-17

## Context

The monorepo needs PR/push checks, dependency review, integration tests and
Docker image security validation.

## Decision

Use GitHub Actions for backend/frontend npm CI, Compose integration, k6 smoke,
workflow linting, dependency review, Docker image builds and Trivy scans.
Keep the reusable deployment workflow as a non-deploying validation handoff
until cloud architecture and environments are approved.

## Alternatives

- Jenkins/self-hosted CI: more execution control but adds infrastructure and
  maintenance.
- GitLab CI or another hosted CI: viable, but GitHub repository governance and
  Actions integration are already used.
- Direct deployment from CI on every push: rejected because production
  environments, artifact promotion and approval controls are not ready.

## Consequences and limitations

- PR/push branches are `develop`, `main`, and `release/**`; workflow dispatch
  is available.
- CI validates and builds images but does not publish or deploy them.
- Trivy applies HIGH/CRITICAL findings; SARIF mode requires
  `limit-severities-for-sarif: true` to apply the intended severity filter.
- GitHub branch protection and protected environment reviewers must be set in
  repository settings, not assumed from workflow YAML.
- Dependabot groups compatible updates, limits PRs and ignores selected
  unreviewed majors while retaining security updates.
