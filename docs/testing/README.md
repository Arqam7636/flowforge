# Testing strategy

FlowForge is tested as a pyramid, with extra weight on the execution engine's distributed
correctness. Results of actual runs are recorded in
[`docs/verification/REPORT.md`](../verification/REPORT.md); this page only describes the suites.

| Layer                       | Tooling                                            | Location                                                                     | Command                          |
| --------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------- | -------------------------------- |
| Contract fixtures (TS ↔ Go) | Vitest, `go test`                                  | `tests/fixtures/**` consumed by both                                         | `make test`                      |
| Unit (TS)                   | Vitest                                             | `packages/*/test`, `apps/api/src/**/*.spec.ts`, `apps/web/src/**/*.test.tsx` | `pnpm test`                      |
| Unit (Go)                   | `go test` (table-driven), fuzzing                  | `services/engine/internal/**`                                                | `make test-go`, `make test-race` |
| Integration                 | Testcontainers (PostgreSQL 18.7, Redis 8.6)        | Go: `-tags integration`; API: vitest project `integration`                   | `make test-integration`          |
| End-to-end                  | Playwright (Chromium) on the compose stack         | `tests/e2e/specs`                                                            | `make test-e2e`                  |
| Resilience                  | Bash + Docker fault injection on the compose stack | `tests/resilience`                                                           | `make test-resilience`           |
| Performance                 | k6 (pinned container), Go benchmarks               | `tests/load`, `*_test.go` `Benchmark*`                                       | `make benchmark`                 |
| Security                    | integration suites + scanners                      | API/engine tests, `scripts/security-scan.sh`                                 | `make security-scan`             |

## Principles

- **Real infrastructure for integration**: transactions, `SKIP LOCKED`, triggers, Redis consumer
  groups and `XAUTOCLAIM` are exercised against real PostgreSQL and Redis, never in-memory fakes.
- **Generated, not hand-picked, authorization tests**: the RBAC suite iterates every route in
  `packages/contracts/src/routes.ts` × every role and asserts the permission matrix; the tenant
  isolation suite tries every resource type with identifiers from another workspace.
- **Golden fixtures** keep TypeScript and Go in agreement (workflow validation, expressions,
  encryption, webhook signatures).
- **Deterministic fixtures**: workflows call the local `fixtures` service
  (`services/engine/cmd/fixtures`), never public third-party APIs.
- **Do not weaken tests to pass**: a failing test is fixed or the defect is recorded in
  `PROJECT_STATUS.md`; assertions are not loosened and tests are not skipped silently.

## Coverage policy

Coverage is measured with `go test -coverprofile` and Vitest's V8 provider (`make coverage`).
Targets: ≥ 80 % lines for engine orchestration, expression, workflow-validation, node and
HTTP-client packages, and for the API's auth, authorization and crypto modules. Generated code
(`sqlc` output, `src/generated/**`, OpenAPI client types) is excluded by path rules in the
respective configs. Measured numbers are reported in the verification report, never estimated.

## Race detection

`go test -race` runs in CI on Linux and locally on macOS (arm64 supported). Integration tests also
run under `-race` in `make test-integration` when `RACE=1` is set.
