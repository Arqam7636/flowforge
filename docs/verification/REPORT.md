# Verification report

|                    |                                                                                                                         |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Verification dates | 2026-12-12 to 2026-12-13                                                                                                |
| Final commit       | `c3b915a`. Each result below names the commit it ran at; see "Freshness"                                                |
| Environment        | Apple M3 Pro (12 cores), macOS 27.2.1, Docker Desktop 27.4.0 (VM: 12 vCPUs, 7.65 GiB), all services in Docker           |
| Runtimes           | Node.js 24.24.0, pnpm 10.34.10, Go 1.27.5, PostgreSQL 18.7, Redis 8.6.10, Caddy 2.11.9                                  |
| Claim level        | **Locally verified release candidate.** Not deployed. CI workflows never executed on GitHub. Not independently audited. |

Each result below was produced by actually running the command shown, on this machine.
Machine-readable outputs are in [`evidence/`](evidence/). Where something wasn't executed, the
report says so.

## Summary

| Check                                                                                                   | Command                                                   | Result                                                                                                                | Commit                                                                 |
| ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Format, ESLint, typecheck (all packages incl. e2e), TS unit tests, `go vet`, `go test -race`, doc links | parts of `make verify` that need no Docker                | **pass**: 108 + 7 + 44 + 74 TS tests; 7 Go packages race-clean                                                        | `c3b915a`                                                              |
| Full core gate incl. golangci-lint and contract drift (sqlc, OpenAPI, client, validators, fixtures)     | `make verify`                                             | **exit 0**                                                                                                            | `b353775`                                                              |
| golangci-lint after the validator rewrite                                                               | `golangci-lint run ./...` (v2.16.0 image)                 | **0 issues**                                                                                                          | `98acd2e`                                                              |
| Engine integration (Testcontainers PostgreSQL 18.7 + Redis 8.6.10, `-race`)                             | `go test -tags integration -race ./...`                   | **pass** (31 integration test functions)                                                                              | `b353775`; `internal/itest` re-run after the `x/net` bump at `82f98bd` |
| API integration (Testcontainers)                                                                        | `pnpm --filter @flowforge/api exec vitest run --coverage` | **373 / 373 passed** (13 files)                                                                                       | `b353775`                                                              |
| End-to-end (Playwright, Chromium, compose stack)                                                        | `pnpm --filter @flowforge/e2e test`                       | **15 / 15** in three full runs. JSON evidence was **not** saved (a copy step failed silently).                        | `60ff941` (×2), `82f98bd` (×1, patched images)                         |
| Resilience / fault injection                                                                            | `make test-resilience`                                    | **13 / 13 scenarios** ([json](evidence/resilience-2026-12-12.json))                                                   | `731a10a`                                                              |
| Fuzzing (30 s each)                                                                                     | `go test -fuzz`                                           | template parser 1.54 M execs; validator 4.52 M execs; no failures after the fix ([txt](evidence/fuzz-2026-12-12.txt)) | `98acd2e`                                                              |
| Security scans                                                                                          | `make security-scan`                                      | pnpm audit 0 · govulncheck 0 · gitleaks 0 · Trivy 0 fixable HIGH/CRITICAL, after remediation                          | `82f98bd`                                                              |
| Load tests (k6)                                                                                         | `bash tests/load/benchmark-suite.sh`                      | targets met (below) ([raw](evidence/load/))                                                                           | `82f98bd`                                                              |
| Go benchmarks                                                                                           | `go test -bench`                                          | recorded ([txt](evidence/go-bench-2026-12-12.txt))                                                                    | `98acd2e`                                                              |
| Backup/restore drill                                                                                    | `make backup-restore-drill`                               | **passed** ([txt](evidence/backup-restore-drill-2026-12-12.txt))                                                      | `2238730`                                                              |
| Production compose smoke test                                                                           | `compose.production.yaml` with generated secrets          | **all services healthy over HTTPS; unsafe config refused** ([txt](evidence/production-smoke-2026-12-12.txt))          | `2238730`                                                              |
| API dev mode (`make dev` API part)                                                                      | `pnpm --filter @flowforge/api dev`                        | `/readyz` 200, register 201, no DI metadata warnings (after replacing tsx)                                            | `951d566`                                                              |
| Production config static check                                                                          | `scripts/validate-production-config.sh`                   | OK                                                                                                                    | `b353775`                                                              |
| Stack bring-up                                                                                          | `make up && make seed`                                    | all services healthy on first start (working tree, **not** a fresh clone)                                             | `731a10a`                                                              |

### Freshness

Code that changed after the Docker-based suites last ran:

- the engine's JSON-Schema error rendering (`98acd2e`; Go unit, race and fuzz tests re-ran);
- Caddy HSTS and the `web` health check (`2238730`, `43d4b4e`);
- the API dev script (`951d566`).

Engine/API integration, e2e and resilience suites were **not** re-run at the final commit. They
were about to run when Docker Desktop failed (see below). None of those changes alter execution
semantics, but this is not verified.

### Not executed because Docker Desktop failed

At the end of the session the host disk filled to 1.1 GiB free. The Docker VM's ext4 filesystem
hit I/O errors and remounted read-only, and Docker Desktop did not recover after a restart. The Go
build cache was then cleaned with the maintainer's approval, leaving 39 GiB free. Blocked by
that failure:

- the observability end-to-end check: Prometheus targets up, one query per job, traces sharing ids
  across api/orchestrator/worker in the collector;
- a **fresh-clone** bring-up (`git clone` → `make bootstrap` → `make up` → `make seed` → run an
  example → `make verify`);
- re-running the Docker-based suites at `c3b915a`, and saving e2e JSON evidence.

## Test counts

| Suite                                                                                                                                                                                                | Tests                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `packages/workflow-schema` (golden workflow + expression fixtures, units)                                                                                                                            | 108                                                                           |
| `packages/contracts`                                                                                                                                                                                 | 7                                                                             |
| `apps/api` unit                                                                                                                                                                                      | 44                                                                            |
| `apps/api` integration, including the 44 unit tests (generated RBAC matrix 184 cases, tenant isolation, auth, CSRF, rate limits, webhooks, SSE, credentials, idempotency, concurrency, schema drift) | 373                                                                           |
| `apps/web` unit                                                                                                                                                                                      | 74                                                                            |
| Go unit packages (`config`, `credentials`, `expr`, `nodes`, `httpclient`, `observability`, `workflow`)                                                                                               | all pass with `-race`; includes the TS↔Go golden fixtures and crypto fixtures |
| Go integration (`internal/itest`)                                                                                                                                                                    | 31 test functions                                                             |
| Playwright                                                                                                                                                                                           | 15 journeys                                                                   |
| Resilience                                                                                                                                                                                           | 13 scenarios                                                                  |

## Coverage (measured)

| Component                                                      | Coverage                                                           | Method                                                        |
| -------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------- |
| Engine, all `internal/...` (unit + integration, merged)        | **83.5 %** of statements                                           | `-coverpkg=./internal/...`                                    |
| `orchestration` / `execution` / `expr` / `workflow`            | 81.9 % / 81.9 % / 88.6 % / 90.8 %                                  | per-package from the merged profile                           |
| `nodes` / `nodes/httpclient` / `scheduler` / `queue` / `relay` | 82.5 % / 89.7 % / 83.2 % / 80.7 % / 77.1 %                         | ″                                                             |
| `internal/app` (process wiring)                                | 0 %                                                                | exercised only by running binaries (compose, e2e, resilience) |
| API (unit + integration)                                       | **94.78 % lines**, 95.36 % functions                               | Vitest V8                                                     |
| API `src/auth` / `src/common`                                  | 93.9 % / 93.1 % statements                                         | reported by the API build-out run                             |
| Workflow validator (TS)                                        | 93.8 % statements                                                  | Vitest V8                                                     |
| Web                                                            | ≈ 25 % lines overall; editor model/connection/draft-saver 85–100 % | page components covered by Playwright, not unit tests         |

Generated code (sqlc `dbq`, `src/generated/**`) counts in the engine total. Excluding it wouldn't
change the conclusion. Coverage thresholds are documented but not yet enforced in CI configuration.

## Distributed-correctness evidence (resilience suite)

`tests/resilience/run.mjs` runs on the compose stack with 6 s leases and 1 s reconciliation:

| Scenario                                                             | Outcome                                                                         |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| worker SIGKILL mid-node                                              | attempts `[ABANDONED, SUCCEEDED]`, execution succeeded                          |
| worker crash after commit, before XACK                               | redelivered message didn't re-execute (1 attempt, 1 `node.succeeded`)           |
| orchestrator stopped mid-execution                                   | execution held RUNNING, then completed after restart                            |
| relay crash after XADD, before marking published                     | duplicate publication harmless (1 `execution.started`)                          |
| Redis stopped for 10 s                                               | 5/5 executions succeeded                                                        |
| `ff:tasks` stream deleted with pending work                          | 5/5 succeeded; 5 `recovery.redispatched` events                                 |
| PostgreSQL stopped for 8 s                                           | 3/3 succeeded                                                                   |
| 5 duplicate dispatch messages injected                               | 1 attempt, 1 success event                                                      |
| stalled worker (lease expired)                                       | attempts `[ABANDONED, SUCCEEDED]`; stale result discarded and logged            |
| restart during a durable delay                                       | delay held for ≥ 8 s (observed 8,045 ms), execution succeeded                   |
| restart during retry wait                                            | 2 attempts (`FAILED:retryable`, `SUCCEEDED`)                                    |
| ambiguous non-idempotent POST, worker killed after the external call | node `OUTCOME_UNKNOWN`, execution FAILED, external counter **1** (not repeated) |
| 2 scheduler replicas + restart, `* * * * *` schedule                 | 3 occurrences, exactly 1 execution each                                         |

The host also slept unplanned for 558 s in the middle of an e2e run, which served as an
additional, uncontrolled fault. After wake, expired leases were recovered, a stale result was
discarded by fencing, and every affected execution completed.

## Performance (measured)

Full method and analysis: [`docs/testing/performance.md`](../testing/performance.md).

| Workload                                      | Result                                                                                                                           |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 25 executions/s × 5 min (target)              | 7,501/7,501 accepted, 0 % errors, creation p95 **6.9 ms** (target < 300 ms), 7,502 SUCCEEDED (1 setup run), end-to-end p95 16 ms |
| 100/s × 1 min, 2 workers                      | 6,001/6,001, 0 % errors, creation p95 6.4 ms, end-to-end p95 17 ms                                                               |
| webhook 25/s · branching 25/s · parallel 25/s | 0 % errors; all executions succeeded; end-to-end p95 13 / 19 / 19 ms                                                             |
| list workflows, 20 VUs                        | 172 req/s, 0 % errors, p95 25.8 ms                                                                                               |
| scaling, 40/s worker-bound, 1 / 2 / 4 workers | drain 131 s / 33 s / none (kept up, end-to-end p95 0.57 s)                                                                       |

## Defects found by verification and fixed

| Found by         | Defect                                                                                                                      | Fix                                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Playwright       | Live execution graph showed stale or missing nodes: fresh node objects every second → React Flow treated them as unmeasured | `ReadOnlyGraph` owns node state (`useNodesState`), overlays update in place                               |
| Playwright       | @xyflow/react 13 reads numeric `fitView` padding as pixels → every fit had zero padding                                     | percentage paddings; fit after measured `dimensions` change                                               |
| Playwright       | Click-to-add stacked nodes on top of each other                                                                             | placement next to the selection without overlap                                                           |
| Validator fuzzer | Non-deterministic schema error messages (map-order property lists)                                                          | deterministic error-tree rendering; regression seeds committed                                            |
| govulncheck      | GO-2026-7051 (IDNA CPU exhaustion) reachable from the HTTP node                                                             | `golang.org/x/net` v0.65.0                                                                                |
| Trivy            | HIGH CVEs: Alpine packages; npm-bundled `tar` in the API image; Caddy-bundled Go modules                                    | `apk upgrade`, npm/corepack removed from runtime, Caddy rebuilt with patched modules                      |
| Backup drill     | `backup.sh`/`restore.sh` failed on bash 3.2 (`set -u` + empty array)                                                        | portable expansion                                                                                        |
| Backup drill     | `web` had no health check, so `up --wait` returned early                                                                    | health check added                                                                                        |
| Production smoke | No HSTS header                                                                                                              | `Strict-Transport-Security` in Caddy                                                                      |
| e2e/load harness | Auth rate limit (20/15 min/IP) exhausted by test suites; k6 origin/cookie handling                                          | dev-only higher limit; load overlay; harness fixes (rate limiting itself stays tested in API integration) |

## Checks not executed

- **GitHub Actions** (`ci`, `security`, `release`): written with SHA-pinned actions, never run.
  CodeQL ran nowhere. Release images, SBOM upload and provenance were never produced.
- Real ACME certificate issuance, real SMTP delivery, external managed PostgreSQL/Redis over TLS.
- Multi-host deployment, sustained multi-hour load, real third-party network latency.
- Upgrade from a previous schema version: no earlier release exists. The migration up/down/up
  round trip is covered by an engine integration test.
- Accessibility audit (axe or screen reader); the narrow-screen editor layout.
- OpenTelemetry export to a real collector, and the Grafana dashboards rendering data. Configs
  validated with `promtool` (rules) and `caddy validate`; the dashboards were generated but not
  viewed.

## Remaining limitations and release blockers

No **known** critical or high-severity defects are open. These require owner action before any
public or production release:

1. Run CI on GitHub and make it green: required checks, branch protection
   ([github-setup](../operations/github-setup.md)).
2. Clear the name "FlowForge" for trademark use ([ADR-0015](../adr/0015-project-naming.md)).
3. Production deployments need real SMTP, a domain and managed secrets.

Accepted limitations are listed in [`README.md`](../../README.md#known-limitations) and
[`PROJECT_STATUS.md`](../../PROJECT_STATUS.md).
