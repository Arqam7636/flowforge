# Project status

Last updated: 2026-12-13. This file is the hand-off record between work sessions. Every "verified"
claim names the command or evidence behind it. The full results are in
[docs/verification/REPORT.md](docs/verification/REPORT.md).

Legend: ✅ implemented and verified · 🟡 implemented, not independently verified · 🔄 in progress ·
⛔ blocked · ⏸ deferred by design

**Overall:** a locally verified release candidate. It hasn't been deployed or independently
audited, and CI hasn't run on GitHub.

## Implemented and verified

| Area                                                                                                                                                        | Evidence                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Toolchain pins (Node 24.24.0, Go 1.27.5, TS 6.0.3, PG 18.7, Redis 8.6.10, Caddy 2.11.9)                                                                     | ADR-0016; builds and tests run on these versions                                                       |
| Schema, migrations (goose, one-shot job), state-machine guard triggers                                                                                      | `make up` (migrate job), engine migration round-trip test, API Drizzle drift test                      |
| Workflow contract: JSON Schemas, registry, TS + Go validators, expression parser/evaluator                                                                  | 57 workflow + 82 expression golden fixtures pass in both languages; fuzzing                            |
| REST contracts, OpenAPI 3.1, generated client, drift check                                                                                                  | `make verify` (`contracts-check`)                                                                      |
| Auth: sessions, CSRF, Argon2id, reset, revocation, rate limits; workspaces, RBAC, invitations, ownership transfer, audit                                    | API integration suite (373), Playwright roles/isolation specs                                          |
| Workflows: drafts with optimistic concurrency, immutable versions, import/export, restore                                                                   | API integration, Playwright specs 06 and 07                                                            |
| Execution engine: outbox relay, DAG advance, retries, delays, deadlines, cancellation, leases + fencing, reconciliation, scheduler, retention, dead letters | engine integration (31), resilience suite (13/13)                                                      |
| Node types (10) incl. SSRF-safe HTTP client and email                                                                                                       | engine unit + integration tests, examples run end to end                                               |
| Webhook ingress (HMAC, timestamp window, replay dedup)                                                                                                      | API integration; live check against the stack                                                          |
| Credentials (AES-256-GCM + AAD, keyring, write-only)                                                                                                        | crypto fixtures (TS↔Go), leakage tests, Playwright spec 04                                             |
| SSE live monitoring with replay/reset/end                                                                                                                   | API integration; Playwright spec 03 (live, reconnect, refresh)                                         |
| Web app: dashboard, workflows, visual editor, executions, credentials, schedules, webhooks, settings, account                                               | Playwright 15/15; real screenshots in `docs/images`                                                    |
| Dev compose, production compose, Caddy (CSP, HSTS), health checks                                                                                           | `make up`; production smoke test over HTTPS; `validate-production-config.sh`                           |
| Unsafe production configuration rejected                                                                                                                    | production smoke test (dev secrets, dev key, fault injection all refused)                              |
| Observability: 4/4 Prometheus targets, metrics from all services, 6 Grafana dashboards, traces across api/orchestrator/worker                               | `make up-observability` + queries (`docs/verification/evidence/observability-2026-12-13.txt`)          |
| Fresh clone → bootstrap → up → seed → example → verify                                                                                                      | `docs/verification/evidence/fresh-clone-2026-12-13.txt`                                                |
| All Docker-based suites at the final code commit                                                                                                            | REPORT "Re-run at the final code commit"                                                               |
| Backup and restore                                                                                                                                          | `make backup-restore-drill` passed                                                                     |
| Security scanning                                                                                                                                           | `make security-scan`: all pass after remediation                                                       |
| Performance                                                                                                                                                 | k6 suite + Go benchmarks; targets met ([performance.md](docs/testing/performance.md))                  |
| Documentation                                                                                                                                               | README, 16 ADRs, threat model, architecture, data model, 8 deep dives, operations guides, testing docs |

## Implemented but not independently verified

| Area                                                                                    | Why                                                                    |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| GitHub Actions `ci`, `security` (incl. CodeQL), `release` (GHCR push, SBOM, provenance) | require a GitHub repository; never executed                            |
| Real SMTP delivery and ACME certificates                                                | only Mailpit and Caddy's internal CA were used                         |
| External managed PostgreSQL/Redis over TLS                                              | documented configuration; not tested                                   |
| Demo mode end to end on a public host                                                   | API and engine restrictions covered by integration tests; not deployed |
| Credential key rotation CLI against really rotated keys                                 | rotation logic unit-tested only                                        |

## Blocked (needs the repository owner)

- Create the GitHub repository, push, and enable the settings in
  [docs/operations/github-setup.md](docs/operations/github-setup.md).
- Trademark/name clearance for "FlowForge" (ADR-0015).
- Optional, before the first push: rewrite commit `98acd2e` to drop the local load-test session and
  webhook values it contained. They are dev-only, revoked and allowlisted; see REPORT
  "Evidence hygiene incident".

## Deferred by design (v1 non-goals or follow-ups)

- High availability, Kubernetes manifests, multi-region.
- Loops, error branches, sub-workflows, user code, a plugin marketplace, SSO/MFA.
- An operator action to resolve `OUTCOME_UNKNOWN` nodes in place (today: inspect and re-run).
- Partitioning of `execution_events`/`node_attempts`; built-in history archival.
- Keyboard-only edge creation in the editor; an automated accessibility audit (axe).
- Enforcing coverage thresholds in CI configuration (measured, documented, not gated).

## Resuming work

- Read `AGENTS.md` first.
- Bring the stack up with `make up && make seed`.
- Run `make verify` before and after changes.
- Slower suites: `make test-integration`, `make test-e2e`, `make test-resilience`.
- On macOS, run long suites under `caffeinate -i`. Host sleep freezes the Docker VM: one e2e run
  was invalidated that way and later re-run.
- Node 24 on the maintainer machine is at `~/.local/share/flowforge-toolchain/node24/bin`.
