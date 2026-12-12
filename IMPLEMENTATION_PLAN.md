# Implementation plan

Milestones follow the phased plan of the project brief. Each milestone lists its acceptance
criteria; `PROJECT_STATUS.md` records which are met **and how that was verified**.

## Phase 0 — Discovery and architecture

* Inspect workspace and toolchain; pin versions after checking official registries
  (Node 24.24.0 LTS, Go 1.27.5, TypeScript 6.0.3, PostgreSQL 18.7, Redis 8.6.10).
* Canonical schema (`database/migrations`), execution semantics, expression language,
  encryption spec, ADRs, threat model, data model.

Acceptance: decisions documented in `docs/adr`; service responsibilities and write ownership
explicit (`docs/architecture/execution-semantics.md §4`); guarantees and non-goals defined.

## Phase 1 — Repository foundation

pnpm workspace, Go module, Docker Compose (Postgres, Redis, Mailpit, fixtures, migrate job,
API, orchestrator, worker, web/Caddy), environment validation, Makefile, CI skeleton.

Acceptance: fresh clone → `make bootstrap && make up` starts everything healthy; `make verify`
runs formatting, lint, typecheck, unit tests.

## Phase 2 — Authentication and workspaces

Sessions, CSRF, Argon2id, password change/reset, workspaces, roles, invitations, ownership
transfer, audit log.

Acceptance: auth journeys pass integration tests; generated RBAC matrix test and tenant
isolation tests pass.

## Phase 3 — Workflow definitions and versioning

Workflow schema + validator (TS and Go) with golden fixtures, drafts with optimistic
concurrency, immutable versions, node registry, OpenAPI contract + generated client.

Acceptance: fixtures pass in both languages; cycles/invalid graphs rejected; versions immutable
(DB trigger + tests); contract drift check passes.

## Phase 4 — Core execution engine

Execution records, transactional outbox, Redis Streams, claims, DAG scheduling, worker pool,
basic node handlers.

Acceptance: sequential and parallel workflows execute; duplicate delivery does not corrupt
state; outcomes persist across restarts (integration tests with real Postgres/Redis).

## Phase 5 — Distributed reliability

Retries, leases, fencing, durable delays, cancellation, timeouts, reconciliation, dead letters.

Acceptance: worker-kill, duplicate-message, stale-worker, durable-timer and Redis-loss tests pass.

## Phase 6 — Integrations and triggers

Webhook trigger (HMAC, replay protection), schedule trigger (DST, dedupe), SSRF-safe HTTP
node, condition/transform/merge/log/email nodes, credentials.

Acceptance: example workflows run; webhook, scheduler, SSRF and credential-leak tests pass.

## Phase 7 — Frontend

Dashboard, workflow list, visual editor, execution monitoring with SSE, credentials,
schedules, webhooks, settings, accessibility.

Acceptance: Playwright journeys pass against the compose stack; dashboard uses real data; SSE
recovers after reconnect.

## Phase 8 — Observability and hardening

Structured logs, Prometheus metrics, OTel traces, Grafana dashboards, alert rules, security
headers/CSP, resource limits.

Acceptance: metrics scraped and dashboards provisioned; sensitive-data tests pass; threat-model
mitigations mapped to tests; residual risks documented.

## Phase 9 — Quality and performance

Resilience suite, security scans, k6 + Go benchmarks, coverage measurement.

Acceptance: required suites pass; measured coverage and benchmark results recorded with
environment details; vulnerabilities triaged.

## Phase 10 — Deployment and polish

Production Compose + Caddy TLS, backup/restore (tested), upgrade/rollback docs, release
workflow, examples, real screenshots, README, deep dives, verification report.

Acceptance: clean-clone setup succeeds; backup/restore tested on disposable infra;
documentation matches implementation; release blockers resolved or reported.

## Execution strategy

Shared contracts (schema, semantics, workflow schema + fixtures, Zod/OpenAPI contracts) were
written first by a single author so that the engine (Go), control plane (NestJS) and web app
(React) could then be built in parallel against them without drifting. Integration, end-to-end,
resilience, performance and documentation work follow once the three components exist.
