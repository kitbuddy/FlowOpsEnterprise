# Enterprise Release and Testing Strategy

**Status:** This is the recommended release model. The checked-in workflow
currently validates changes and builds/scans images; it does not publish images,
deploy QA/staging or production, or implement rollback.

## Branch and promotion model

| Branch / event | Purpose | Required checks / gate |
|---|---|---|
| `feature/<ticket>-<topic>` | Short-lived implementation branch, normally based on `develop`. | Pull request to `develop`; Backend, Frontend, Compose integration, Dependency review (for PRs), Workflow validation, Image build and scan. |
| `develop` | Integration branch for the next release. | Push CI; validate features together. No automatic production deployment. |
| `release/<version>` | Stabilization branch cut from tested `develop`. | Full CI, automated pre-release smoke, release-candidate images built and scanned; QA/staging acceptance and explicit release approval. Fixes flow back to `develop`. |
| `main` | Production-ready source and release record. | Protected PR, required reviews/checks, successful QA/staging evidence, approved release. The current CI runs on pushes/PRs to `main`, but does not deploy. |

CI is configured for pull requests and pushes to `develop`, `main`, and
`release/**`, plus manual dispatch. The workflow does not define a separate
feature-branch push trigger; feature branches receive validation through their
pull request.

## Release candidate and environment gates

Recommended sequence:

1. Cut `release/<version>` from a CI-green `develop` commit.
2. Run clean installs, backend/frontend lint-build-tests, API contract tests,
   authentication/authorization tests, realtime integration, migrations,
   Compose validation and the authenticated smoke profile.
3. Build backend and frontend release-candidate images, scan with Trivy, attach
   an immutable digest and software/dependency evidence. Do not rebuild a
   different artifact for production promotion.
4. Deploy the same candidate to isolated QA. Verify request lifecycle,
   employee/approver/admin authorization, health/readiness, metrics/traces,
   Kafka event delivery, DLQ behavior, Redis cache/rate limiter, Socket.IO
   across instances, migration compatibility and error handling.
5. Promote to staging using the same image digest. Run approved smoke and
   paced load tests only against staging with explicit authorization and an
   agreed test window. Stress/destructive/failure-injection tests require an
   isolated non-production environment and data-reset plan.
6. Require manual approval through a protected GitHub Environment before any
   future production deployment. Review release notes, outstanding risks,
   database migration plan, backups, rollback artifact and monitoring
   readiness before approval.
7. Perform non-destructive post-deployment checks: `/health/live`,
   `/health/ready`, authenticated read-only API smoke, error/latency/consumer
   lag dashboards and trace sampling. Avoid mutations unless a separate
   approved synthetic-data procedure exists.

QA, staging and production environments, protected deployment gates and
artifact promotion are not implemented in the repository. The reusable
`deploy-reusable.yml` is a validation handoff only; it requests no AWS
credentials and performs no deployment.

## Rollback strategy

- Stop promotion immediately on failed health/readiness checks, elevated 5xx,
  unexpected authorization failures, rising consumer lag/DLQ, or an SLO
  breach.
- Prefer rolling application workloads back to the prior known-good immutable
  image digest through the future deployment platform. Do not overwrite or
  rebuild tags.
- Use expand-contract database migrations: deploy backward-compatible schema
  expansion first, then app changes, and remove old schema only in a later
  release. Do not assume a migration can be reversed safely. Restore from a
  verified backup only through an incident-reviewed procedure.
- Recheck health, error/latency dashboards, event processing, and user-facing
  behavior after rollback. Preserve traces/logs and document the cause.
- Do not use database-volume deletion or destructive test cleanup as a
  production rollback.

## Current CI and dependency safeguards

The current workflow runs backend/frontend `npm ci`, lint, builds, tests and
high-severity dependency audits; Compose integration validates config,
migrations, k6 smoke, contract/auth and realtime tests; image validation builds
both Docker images and applies Trivy HIGH/CRITICAL scanning. PR dependency
review checks newly introduced vulnerability severity. CI gates the image job
on prior successful validation. No images are published.

Dependabot checks npm dependencies in backend/frontend and GitHub Actions
weekly, groups related changes and limits open version update PRs to three per
ecosystem. Angular-related updates are grouped and Angular 22 major upgrades
are ignored; version-update major restrictions also exist for selected test
tools, Node types, GitHub Actions and Express. Security updates remain enabled.
At the 2026-12-17 review, Dependabot PRs #16, #17, #19 and #20 were still open,
#18 (Express 5) was closed, and no dependency PR was merged. Recheck live PR
state before making a release decision.

## Branch protection recommendations

Protect `main`, `develop`, and `release/**`; require PRs, stale-review
dismissal, conversation resolution, up-to-date branches and at least one
approval (two for release branches). Require `Backend`, `Frontend`,
`Compose integration`, `Workflow validation`, and `Image build and scan`.
Require `Dependency review` on pull requests. Protect future QA/staging/
production environments; require named reviewers for production and prevent
unreviewed bypass. These settings must be configured in GitHub repository
settings; workflow YAML alone does not enforce branch protection.
