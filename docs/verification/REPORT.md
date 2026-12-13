# Verification report

|                    |                                                                                                                                                          |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Verification dates | 2026-12-12 to 2026-12-13                                                                                                                                 |
| Final code commit  | `72686b8`. Later commits change only docs, evidence, the gitleaks config and the load runner's output sanitising.                                        |
| Environment        | Apple M3 Pro (12 cores), macOS 27.2.1, all services in Docker. Docker Desktop 29.9.3 for the final runs (27.4.0 earlier). Docker VM: 12 vCPUs, ~7.7 GiB. |
| Runtimes           | Node.js 24.24.0, pnpm 10.34.10, Go 1.27.5, PostgreSQL 18.7, Redis 8.6.10, Caddy 2.11.9                                                                   |
| Claim level        | **Locally verified release candidate.** Not deployed. CI workflows never executed on GitHub. Not independently audited.                                  |

Each result below was produced by actually running the command shown, on this machine.
Machine-readable outputs are in [`evidence/`](evidence/). Where something wasn't executed, the
report says so.

## Summary

### Re-run at the final code commit `72686b8` (2026-12-13)

| Check                                                                                                                                                                                              | Command                           | Result                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Full core gate: Prettier, ESLint, golangci-lint, typecheck (incl. e2e), all TS + Go unit tests, `go vet`, `go test -race`, contract drift (sqlc, OpenAPI, client, validators, fixtures), doc links | `make verify`                     | **exit 0**                                                                                                                                                                                                                           |
| **Fresh clone**: `git clone` → `make bootstrap` → `make up` (empty volumes) → `make seed` → run an example → `make verify`                                                                         | see evidence                      | **all passed; tree clean afterwards (no drift)** ([txt](evidence/fresh-clone-2026-12-13.txt))                                                                                                                                        |
| Engine + API integration (Testcontainers PostgreSQL 18.7 + Redis 8.6.10)                                                                                                                           | `make test-integration`           | **pass**: all engine packages incl. `internal/itest`; API integration project 329/329 (373 with the 44 unit tests)                                                                                                                   |
| End-to-end (Playwright, Chromium, compose stack)                                                                                                                                                   | `make test-e2e`                   | **15 / 15**, 0 unexpected, 0 flaky ([json](evidence/e2e-2026-12-13.json))                                                                                                                                                            |
| Resilience / fault injection                                                                                                                                                                       | `make test-resilience`            | **13 / 13 scenarios** ([json](evidence/resilience-2026-12-13.json))                                                                                                                                                                  |
| Observability end to end                                                                                                                                                                           | `make up-observability` + queries | 4/4 Prometheus targets up; metrics from api, orchestrator, worker; 6 Grafana dashboards provisioned; traces from all three services, with API requests linked from orchestrator spans ([txt](evidence/observability-2026-12-13.txt)) |
| Security scans                                                                                                                                                                                     | `make security-scan`              | pnpm audit 0 · govulncheck 0 · gitleaks 0 · Trivy 0 fixable HIGH/CRITICAL ([govulncheck](evidence/govulncheck-2026-12-13.txt))                                                                                                       |
| Backup/restore drill                                                                                                                                                                               | `make backup-restore-drill`       | **passed** ([txt](evidence/backup-restore-drill-2026-12-13.txt))                                                                                                                                                                     |

### Earlier runs (not repeated at the final commit)

| Check                                                 | Result                                                                                                                | Commit    |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------- |
| Load tests (k6), `bash tests/load/benchmark-suite.sh` | targets met (below) ([raw](evidence/load/))                                                                           | `82f98bd` |
| Fuzzing, 30 s each                                    | template parser 1.54 M execs; validator 4.52 M execs; no failures after the fix ([txt](evidence/fuzz-2026-12-12.txt)) | `98acd2e` |
| Go benchmarks                                         | recorded ([txt](evidence/go-bench-2026-12-12.txt))                                                                    | `98acd2e` |
| Production compose smoke test                         | all services healthy over HTTPS; unsafe config refused ([txt](evidence/production-smoke-2026-12-12.txt))              | `2238730` |
| API dev mode                                          | `/readyz` 200, register 201, no DI warnings                                                                           | `951d566` |

Code changes between those commits and `72686b8` don't affect the measured paths:

- the engine's schema-error _message_ rendering;
- Caddy HSTS;
- the web health check;
- the API dev script.

### Evidence hygiene incident (fixed)

The final security scan's gitleaks run flagged the committed k6 summaries: k6 writes `setup()` data
into its summary. For the throwaway load-test user, that data contained:

- the session cookie and CSRF token;
- the signing secrets of that user's webhooks.

All of these come from the local development stack and aren't valid anywhere else. The fix:

- the files were sanitized;
- `tests/load/run.sh` now strips `setup_data`;
- the sessions were revoked in the local database;
- a gitleaks allowlist matches only that historical commit **and** those paths.

The values still exist in the unpushed commit `98acd2e`. Rewriting that history before the first
push is the maintainer's choice.

### Docker Desktop outage (resolved)

During the session the host disk filled (1.1 GiB free). The Docker VM's filesystem remounted
read-only, and Docker Desktop had to be restarted and updated by the maintainer. The Go build cache
was cleaned with the maintainer's approval. Every check in the first table ran after recovery.

## Test counts

| Suite                                                                                                                                                                          | Tests                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `packages/workflow-schema` (golden workflow + expression fixtures, units)                                                                                                      | 108                                                                           |
| `packages/contracts`                                                                                                                                                           | 7                                                                             |
| `apps/api` unit                                                                                                                                                                | 44                                                                            |
| `apps/api` unit + integration (generated RBAC matrix 184 cases, tenant isolation, auth, CSRF, rate limits, webhooks, SSE, credentials, idempotency, concurrency, schema drift) | 373                                                                           |
| `apps/web` unit                                                                                                                                                                | 74                                                                            |
| Go unit packages (`config`, `credentials`, `expr`, `nodes`, `httpclient`, `observability`, `workflow`)                                                                         | all pass with `-race`; includes the TS↔Go golden fixtures and crypto fixtures |
| Go integration (`internal/itest`)                                                                                                                                              | 31 test functions                                                             |
| Playwright                                                                                                                                                                     | 15 journeys                                                                   |
| Resilience                                                                                                                                                                     | 13 scenarios                                                                  |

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
- Grafana dashboards viewed in a browser, and alert rules actually firing (no alert condition was
  induced). Trace export was observed only through the collector's debug exporter, not a tracing
  backend.

## Remaining limitations and release blockers

No **known** critical or high-severity defects are open. These require owner action before any
public or production release:

1. Run CI on GitHub and make it green: required checks, branch protection
   ([github-setup](../operations/github-setup.md)).
2. Clear the name "FlowForge" for trademark use ([ADR-0015](../adr/0015-project-naming.md)).
3. Production deployments need real SMTP, a domain and managed secrets.

Accepted limitations are listed in [`README.md`](../../README.md#known-limitations) and
[`PROJECT_STATUS.md`](../../PROJECT_STATUS.md).
