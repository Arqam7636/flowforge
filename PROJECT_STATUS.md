# Project status

Last updated: 2026-12-12. This file is the hand-off record between work sessions. Every claim in
the "verified" column names the command that verified it; anything not listed there has **not**
been verified.

Legend: ✅ implemented and verified · 🟡 implemented, not independently verified ·
🔄 in progress · ⛔ blocked · ⏸ deferred by design

## Summary

| Area                                                                        | State | Evidence                                                                            |
| --------------------------------------------------------------------------- | ----- | ----------------------------------------------------------------------------------- |
| Toolchain pins (Node 24.24.0, Go 1.27.5, TS 6.0.3, PG 18.7, Redis 8.6.10)   | ✅    | versions checked against registries; `go version` → go1.27.5 via toolchain download |
| Database schema + state-machine guard triggers                              | ✅    | applied to postgres:18.7-alpine; illegal transitions rejected (manual SQL session)  |
| Workflow JSON Schemas, registry, TS validator, expression parser            | ✅    | `pnpm --filter @flowforge/workflow-schema test` → 108 passed; coverage 93.8 % lines |
| Golden fixtures (57 workflows, 27 parse, 32 evaluate, 23 condition, crypto) | ✅    | consumed by TS tests (Go tests pending)                                             |
| REST contracts (Zod), permission matrix, OpenAPI 3.1, generated client      | ✅    | `pnpm --filter @flowforge/contracts test` → 7 passed; client `tsc` build OK         |
| Go engine (orchestrator, worker, migrate, fixtures)                         | 🔄    | being implemented                                                                   |
| NestJS API                                                                  | 🔄    | being implemented                                                                   |
| React web app                                                               | 🔄    | being implemented                                                                   |
| Docker Compose (dev)                                                        | 🟡    | written; not yet started end-to-end                                                 |
| Production compose + validation script                                      | 🟡    | `scripts/validate-production-config.sh` → OK (static checks only)                   |
| CI workflows (ci, security, release)                                        | 🟡    | written with SHA-pinned actions; **never executed on GitHub**                       |
| ADRs (16), threat model, architecture docs                                  | ✅    | documents exist; to be re-checked against final code                                |
| E2E, resilience, load tests                                                 | ⏸→🔄  | pending integration                                                                 |
| Screenshots, benchmarks, verification report                                | ⏸     | require the integrated running system                                               |

## External actions required (cannot be done locally)

- Create the GitHub repository and push (owner decision).
- Configure branch protection, required checks, the `release` environment with reviewers, and
  private vulnerability reporting (see docs/operations/github-setup.md).
- Trademark/name clearance for "FlowForge" (ADR-0015).
- Production domain, SMTP provider, and secrets for any real deployment.
