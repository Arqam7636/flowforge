# AGENTS.md — working agreement for humans and coding agents

This file tells anyone (human or AI agent) changing this repository how it is organised and
what must stay true. Read it before editing. `PROJECT_STATUS.md` records what is done and
verified; `IMPLEMENTATION_PLAN.md` records milestones and acceptance criteria.

## Repository map

| Path                                          | What                                                                                                   | Owner of                                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `apps/api`                                    | NestJS 12 + Fastify control plane (TypeScript)                                                         | auth, workspaces, workflows, versions, credentials, webhooks ingress, schedules config, audit, SSE, REST API |
| `apps/web`                                    | React 19 + Vite SPA                                                                                    | UI only; never an authorization boundary                                                                     |
| `services/engine`                             | Go module `flowforge/services/engine`: `cmd/orchestrator`, `cmd/worker`, `cmd/migrate`, `cmd/fixtures` | execution state machine, outbox relay, timers, reconciliation, scheduler, node handlers                      |
| `packages/workflow-schema`                    | Workflow JSON Schemas, node registry, expression parser, TS validator                                  | the workflow contract                                                                                        |
| `packages/contracts`                          | Zod schemas for every REST request/response + OpenAPI generator                                        | the HTTP contract                                                                                            |
| `packages/api-client`                         | Generated OpenAPI types + typed fetch client                                                           | generated; never hand-edit `src/generated`                                                                   |
| `database/migrations`                         | goose SQL migrations — **the only schema authority**                                                   | schema                                                                                                       |
| `database/queries`                            | sqlc queries for the engine                                                                            | engine SQL                                                                                                   |
| `tests/fixtures`                              | Cross-language golden fixtures (workflows, expressions, crypto, queue messages)                        | contracts                                                                                                    |
| `tests/e2e`, `tests/resilience`, `tests/load` | Playwright, fault injection, k6                                                                        |                                                                                                              |
| `docs/`                                       | architecture, ADRs, security, operations, testing, verification                                        |                                                                                                              |

## Non-negotiable invariants

1. **PostgreSQL is the source of truth.** Redis carries wake-ups and messages only. Never store
   state only in Redis or process memory.
2. **Schema changes only via `database/migrations`** (goose format, forward-only in practice,
   with a `Down` section for local use). Drizzle definitions in `apps/api` mirror the schema
   and are verified by a test; never run `drizzle-kit generate/push`. sqlc reads the same
   migrations.
3. **Follow `docs/architecture/execution-semantics.md` exactly** for state transitions,
   locking order (lock the `executions` row first), fencing and message handling. If you need
   to change semantics, change that document in the same commit.
4. **Every final node write is fenced**: `WHERE state='RUNNING' AND fencing_token=$token`.
   Zero rows affected means "stale; discard and ack".
5. **Database time only** (`now()`) for leases, timers, deadlines and schedules.
6. **No user code execution.** Expressions are parsed/evaluated by the bounded resolver
   described in `docs/architecture/expressions.md`. Never add `eval`, `new Function`, `vm`,
   template engines, shell execution or dynamic plugin loading.
7. **Authorization is server-side and workspace-scoped.** Every query touching tenant data
   filters by `workspace_id` taken from the authorized route context, never from the body.
   Use the central permission matrix (`packages/contracts/src/permissions.ts`, enforced by the API's permission guard).
8. **Secrets never leave the backend in plaintext**: not in API responses, logs, events,
   traces, exports, errors or queue messages. Credential plaintext is only decrypted inside
   the worker immediately before use.
9. **Outbound HTTP from nodes goes through the SSRF-safe client** in
   `services/engine/internal/nodes/httpclient` (resolved-IP validation at dial time).
10. **Never fabricate** test results, coverage, benchmark numbers or screenshots. Docs state
    only what was executed; unexecuted checks are listed as such.

## Toolchain (pinned)

- Node.js **24.24.0** LTS (`.nvmrc`), pnpm **10.34.10** via corepack.
- TypeScript **6.0.3** (typescript-eslint 8.x supports `<6.1`; TS 7 is not yet supported by the
  lint toolchain or `@nestjs/swagger`-era tooling).
- Go **1.27.5** (`toolchain` directive; `GOTOOLCHAIN=auto` downloads it).
- PostgreSQL **18.7**, Redis **8.6.10**, Caddy **2.11.9**, Mailpit **v1.35.0**.

On the maintainer machine Node 24 lives at `~/.local/share/flowforge-toolchain/node24/bin`
(prepend to `PATH`).

## Commands

```
make bootstrap         # install deps, generate code
make up / make down    # docker compose stack
make migrate           # apply migrations (one-shot migrate container)
make verify            # format check, lint, typecheck, unit tests, go vet/test/race, drift checks
make test-integration  # Go + API tests against real Postgres/Redis (Docker required)
make test-e2e          # Playwright against the compose stack
```

## Conventions

- TypeScript: strict, no `any`, validate untrusted input with Zod (API) / ajv (workflow
  schema). Errors are RFC 9457 problem details produced by one exception filter.
- Go: `log/slog`, context everywhere, wrap errors with `%w`, small consumer-side interfaces,
  table-driven tests, no global mutable state, no unbounded goroutines.
- SQL: explicit column lists, parameters only, bounded `LIMIT`s on scans.
- Tests: real Postgres/Redis for integration (Testcontainers); mocks only for external HTTP/SMTP.
- Commits: Conventional Commits (`feat:`, `fix:`, `test:`, `docs:`, `chore:`, `ci:`,
  `security:`, `perf:`, `refactor:`).
- Comments explain _why_ (invariants, races, security), not what.
