# Contributing to FlowForge

Thanks for your interest! Please read [`AGENTS.md`](AGENTS.md) first: it lists the invariants
every change must preserve. Be kind ([Code of Conduct](CODE_OF_CONDUCT.md)), and report security
issues privately ([SECURITY.md](SECURITY.md)).

## Local setup

Requirements: Docker (Desktop or Engine with Compose v2), Node.js 24.24.0 (`.nvmrc`), Go 1.27
(`GOTOOLCHAIN=auto` downloads the pinned toolchain), GNU Make, Python 3 (fixture generation).

```bash
make bootstrap      # pnpm install --frozen-lockfile, build shared packages, go mod download
make up             # full stack on http://localhost:8080 (Mailpit on :8025)
make seed           # demo accounts + example workflows (development only)
make dev            # API + web with hot reload on the host, infra in Docker
```

On Windows use WSL2 with Docker Desktop; run all commands inside the WSL distribution.

## Project conventions

- Conventional Commits (`feat:`, `fix:`, `test:`, `docs:`, `refactor:`, `perf:`, `ci:`, `chore:`,
  `security:`).
- TypeScript strict mode, no `any`, Zod at trust boundaries; Go: `gofmt`, `golangci-lint`, contexts
  everywhere, wrapped errors, table-driven tests.
- Comments explain _why_ (invariants, races, security), not _what_.
- Never commit secrets, real credentials, `.env` files or generated caches.

## Running tests

| Command                 | What                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------- |
| `make verify`           | formatting, lint, typecheck, unit tests (TS + Go), `go vet`, race tests, contract drift |
| `make test-integration` | engine + API against real Postgres/Redis (Testcontainers; Docker required)              |
| `make test-e2e`         | Playwright journeys against the compose stack                                           |
| `make test-resilience`  | fault-injection scenarios (kills workers, drops Redis messages, …)                      |
| `make benchmark`        | Go benchmarks + k6 load scenarios                                                       |
| `make security-scan`    | audits, govulncheck, gitleaks, Trivy                                                    |

See [docs/testing](docs/testing/README.md) for details.

## Writing migrations

1. Add a new file `database/migrations/<000NN>_description.sql` with `-- +goose Up` and
   `-- +goose Down` sections. Never edit a migration that has been released.
2. Prefer additive, backwards-compatible changes (add nullable column → backfill → constrain in a
   later release) so the previous application version keeps working during rolling upgrades.
3. Update the Drizzle mirror in `apps/api/src/db/schema.ts` and sqlc queries in
   `database/queries`, regenerate sqlc (`cd services/engine && docker run --rm -v "$PWD/../..":/src -w /src/services/engine sqlc/sqlc:1.31.1 generate`), and run
   `make test-integration` (the drift test fails if Drizzle and the database disagree).
4. Document new invariants in `docs/architecture/data-model.md`.

## Adding a node type

1. **Contract**: add `packages/workflow-schema/schema/nodes/<type>.v1.schema.json` and an entry
   in `schema/registry.v1.json` (handles, retry/timeout support, executor). If the node accepts
   expressions, list its fields in `EXPRESSION_FIELDS` (`src/registry.ts`) and in
   `docs/architecture/expressions.md`.
2. **Fixtures**: add valid and invalid cases to `scripts/generate-workflow-fixtures.py`, run it.
3. **Validators**: TS (`packages/workflow-schema/src/validate.ts`) and Go
   (`services/engine/internal/workflow`) for any semantic rules; `make contracts-check` copies the
   schema into the engine and fails on drift.
4. **Handler**: implement it in `services/engine/internal/nodes`, classify errors (retryable,
   permanent, ambiguous) and declare whether the operation is idempotent. Side effects must be
   context-aware and bounded (time, bytes).
5. **UI**: add a configuration form in `apps/web/src/features/editor/panels/node-forms.tsx`.
6. **Tests**: handler unit tests, an integration test through the engine, and docs.

## Extending the workflow schema

The definition is versioned (`schemaVersion`). Backwards-compatible additions (optional fields)
stay in version 1 and must be accepted by both validators and the engine. Breaking changes need
`schemaVersion: 2`, a new schema file, engine support for both versions, and an ADR.

## Pull requests

- Keep PRs focused; include tests for behaviour changes.
- Describe how you verified the change — only list checks you actually ran.
- CI must be green: `ci` (format, lint, typecheck, unit, Go race, contract drift, integration, e2e,
  image builds) and `security` workflows.
