# Changelog

All notable changes are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased] — 1.0.0 release candidate

### Added

- **Execution engine (Go):**
  - orchestrator: transactional outbox relay, DAG advancement with explicit edge resolution,
    durable timers, state-based reconciliation, cron scheduler with IANA timezones and
    occurrence deduplication, retention;
  - workers: fenced task leases with heartbeats;
  - ten node types, including an SSRF-safe HTTP client;
  - dead letters, Prometheus metrics, OpenTelemetry tracing, and fault-injection hooks that are
    refused in production.
- **Control plane (NestJS + Fastify):**
  - sessions with CSRF protection and Argon2id;
  - workspaces, RBAC, invitations, audit log;
  - workflows with drafts, immutable versions, import/export and restore;
  - idempotent execution creation, cancellation, re-run;
  - signed webhook ingress, encrypted credentials, SSE monitoring, overview statistics;
  - demo mode.
- **Web app (React):** visual DAG editor, live execution view, dashboard, and the credentials,
  schedules, webhooks, settings and account pages, in light and dark themes.
- **Contracts:** workflow JSON Schemas with TS and Go validators and golden fixtures; Zod REST
  contracts; generated OpenAPI 3.1 spec and typed client; a drift check.
- **Operations:**
  - development and production Compose files and Caddy with CSP and HSTS;
  - backup/restore scripts with a tested drill;
  - Grafana dashboards, Prometheus alerts, CI/security/release workflows.
- **Testing:** unit, fuzz, Testcontainers integration, Playwright e2e, fault-injection
  resilience suite, k6 load tests and Go benchmarks.
- **Documentation:** ADRs, threat model, architecture, deep dives, operations guides and the
  verification report.

### Security

- Upgraded `golang.org/x/net` to fix GO-2026-7051, reachable from the HTTP node.
- Removed npm and corepack from the API runtime image.
- Rebuilt Caddy with patched bundled modules.
