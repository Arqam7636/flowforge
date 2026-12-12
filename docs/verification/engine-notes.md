# Engine verification notes (services/engine)

Recorded by the engine implementation pass on 2026-12-12. Every number below comes from
commands executed in this environment; nothing was estimated.

## Environment

- macOS (Darwin 27.2.0, arm64, 12 CPUs), Docker Desktop 27.4.0 (8 GB VM)
- Go 1.27.5 (via the go.mod `toolchain` directive; host go1.23.6 auto-downloads it)
- Testcontainers images: `postgres:18.7-alpine`, `redis:8.6.10-alpine`
- sqlc via `sqlc/sqlc:1.31.1`, lint via `golangci/golangci-lint:v2.16.0`

## What was built

| Area                                                                                                                       | Location                                                    |
| -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Binaries `migrate`, `orchestrator`, `worker`, `fixtures` (each long-running one has `healthcheck`)                         | `services/engine/cmd/*`                                     |
| Durable state transitions (start, advance, timers, deadlines, reconcile, lease recovery, claim, fenced completion, cancel) | `internal/orchestration`                                    |
| Worker runtime (bounded pool, `XAUTOCLAIM`, heartbeat, panic recovery, outcome mapping, dead letters, graceful shutdown)   | `internal/execution`                                        |
| Transactional outbox relay (SKIP LOCKED claims, LISTEN/NOTIFY wake-up, bounded backoff)                                    | `internal/relay`                                            |
| Scheduler (strict cron, embedded tzdata, DST rules, missed-run policies, multi-replica dedupe)                             | `internal/scheduler`, `internal/workflow/cron.go`           |
| Retention + gauges + acked-only stream trimming                                                                            | `internal/maintenance`                                      |
| Go workflow validator (embedded schema copies + drift test), expression evaluator                                          | `internal/workflow`, `internal/expr`                        |
| Node handlers: condition, transform, merge, log, http_request (SSRF-safe client), email_notification                       | `internal/nodes`, `internal/nodes/httpclient`               |
| Credential keyring (AES-256-GCM + AAD)                                                                                     | `internal/credentials`, `internal/execution/credentials.go` |
| Metrics, tracing (span links over async hops), structured logs, `/livez` `/readyz` `/metrics`                              | `internal/observability`                                    |
| sqlc queries / generated code                                                                                              | `database/queries/*.sql`, `internal/persistence/dbq`        |
| Image (distroless nonroot, 131 MB)                                                                                         | `services/engine/Dockerfile`                                |

## Commands executed and results

| Command (from `services/engine`)                                               | Result                                                                                 |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `gofmt -l .`                                                                   | no files                                                                               |
| `go vet ./...` and `go vet -tags integration ./...`                            | clean                                                                                  |
| `golangci-lint run ./...` (v2.16.0, `.golangci.yml`, includes integration tag) | **0 issues**                                                                           |
| `go test -race -count=1 ./...`                                                 | all packages `ok`; **184 test cases (39 top-level tests + subtests) passed, 0 failed** |
| `go test -race -tags integration -count=1 -v ./internal/itest/`                | **30/30 integration tests passed** (57.9 s)                                            |
| `go test -run XXX -fuzz FuzzParseTemplate -fuzztime 20s ./internal/expr/`      | 3.5 M executions, no failures                                                          |
| `docker build -f services/engine/Dockerfile .` (repo root)                     | built; `migrate` prints usage; `orchestrator healthcheck` exits 1 with no server       |

### Measured coverage

`go test -tags integration -coverpkg=./internal/... ./internal/...` (unit + integration tests
combined): **83.5 % of statements** in `internal/...`. Per package:

| Package              | Coverage |     | Package     | Coverage |
| -------------------- | -------- | --- | ----------- | -------- |
| orchestration        | 81.9 %   |     | workflow    | 90.8 %   |
| expr                 | 88.6 %   |     | nodes       | 82.5 %   |
| nodes/httpclient     | 89.7 %   |     | execution   | 81.9 %   |
| scheduler            | 83.2 %   |     | queue       | 80.7 %   |
| relay                | 77.1 %   |     | maintenance | 96.1 %   |
| config               | 91.9 %   |     | credentials | 94.1 %   |
| observability        | 75.5 %   |     | persistence | 77.8 %   |
| app (process wiring) | 0 %      |     |             |          |

`internal/app` (start-up wiring) and `cmd/*` are exercised only by running the binaries; the
compose stack covers them.

## Integration scenarios proven (real Postgres + Redis, real migrations)

Functional: sequential workflow with references and redaction · parallel branches with measured
overlap and deterministic merge order · condition skip + merge without deadlock, and an
all-inactive merge becoming SKIPPED · published versions immutable (trigger).

Distributed correctness: duplicate dispatch messages (20 copies, 2 workers) → one attempt, one
side effect at the fixture, one success event · stale worker fenced out after lease expiry
(late result discarded, attempt marked ABANDONED, `recovery.lease_expired` event) · lease expiry
on a non-idempotent POST → `OUTCOME_UNKNOWN`, never retried · Redis `FLUSHALL` mid-execution
recovered by the reconciler (`recovery.redispatched`) · QUEUED execution with its outbox row
deleted still starts · relay crash after `XADD` before marking → row republished, execution
started exactly once · retry timer survives stopping every process · delay timer survives
orchestrator restart (no process holds the timer) · 3 orchestrators + 4 workers, 40 parallel
executions: every node attempted exactly once, work spread across workers, gap-free event
logs · workspace concurrency limit 1 never exceeded · poison messages dead-lettered and acked ·
`worker.stall_before_complete` fault → attempt 1 ABANDONED, attempt 2 SUCCEEDED.

Failure semantics: bounded retries then FAILED with fail-fast cancellation of downstream nodes ·
404 not retried despite `maxAttempts: 5` · node timeout retried then `TIMED_OUT` · workflow
deadline → `TIMED_OUT` with the running node cancelled · cancellation while QUEUED, while an
HTTP call is in flight (interrupted promptly), and during RETRY_WAIT (no further attempt) ·
terminal states unchanged under 20 concurrent advance/cancel/start calls and rejected direct
SQL rewrites.

Triggers and security: scheduler plans in-timezone, 8 concurrent schedulers fire a due
occurrence once (unique key also blocks re-fire after restart) · missed-run `skip` vs
`catch_up_one` (one execution for the latest occurrence) · disabled schedules don't fire;
invalid timezone reported; stale plan for an older `config_version` discarded · credential
decrypted only in the worker, plaintext absent from outputs/events/attempt errors/outbox/
ciphertext, `last_used_at` updated, cross-workspace and revoked credentials rejected, ciphertext
moved to another row fails AAD check · SSRF: metadata IP, loopback, IPv4-mapped loopback and
`file://` rejected inside a workflow with no retries · email: delivered via SMTP with dot-
stuffing, header-injection recipient rejected, connection dropped after DATA → `OUTCOME_UNKNOWN`
without retry, disabled mode → `email-disabled` without connecting · demo delay cap · retention
deletes old terminal executions (cascading events) and never active ones · migrations
up → down to 0 → up on an empty database.

Unit level (no containers): all 12 valid + 45 invalid workflow fixtures produce the same codes as
the TypeScript validator; all expression parse/evaluate/condition fixtures; Node-produced
AES-GCM ciphertexts decrypt in Go; DST behaviour; retry backoff/jitter/Retry-After; config
validation incl. production/demo/fault-injection rules; SSRF policy with real dials
(loopback httptest server, attacker DNS answers, mixed answers, decimal IPv4, allowlist-only).

## Spec and migration changes made by this pass

1. `00003_execution_engine.sql`: added indexes `node_executions_workspace_running_idx`
   (per-workspace running-node limit) and `node_attempts_started_idx` (email rate limit); added
   the legal transition `READY → FAILED` (orchestrator rejects a node by deployment policy, used
   by the demo delay cap). The doc diagram was updated accordingly.
2. `execution-semantics.md`: documented in-transaction hops (each intermediate state persisted
   in order); `statement_timestamp()` as the database clock; trigger node output =
   `executions.trigger_input` verbatim (producers store the final `{"body": …}` shape); the
   reconciler starts stale QUEUED executions directly instead of inserting an outbox row;
   backpressure / dead-letter / shutdown behaviour.
3. Scheduler contract for the API: when changing a schedule set `next_fire_at = NULL`,
   `last_error = NULL` and bump `config_version` (documented in `services/engine/README.md`).

## Integration requirements for the rest of the stack

- Compose services use the image binaries `migrate up`, `orchestrator`, `worker`, `fixtures`
  and `<binary> healthcheck` for health checks; ports 9090 / 9091 / 8085.
- Environment variable names are listed in `services/engine/README.md`. The development key in
  `.env.example` (`dev1:Zmxvd2ZvcmdlLWRldi1rZXktZG8tbm90LXVzZSEhISE=`) is rejected in production
  and demo.
- The API must store manual trigger input as `{"body": <input>}` and webhook input as
  `{"body", "headers", "query", "receivedAt"}` in `executions.trigger_input`.
- Worker in compose needs `ENGINE_HTTP_ALLOWED_HOSTS=fixtures` to reach the fixture service.

## Known limitations

- A worker blocked by `ENGINE_WORKSPACE_MAX_RUNNING_NODES` leaves the message pending; it is
  retried after `ENGINE_CLAIM_IDLE` (default 60 s), so backpressure adds latency rather than
  spinning.
- `$toNumber`/arithmetic use IEEE-754 doubles; integers above 2^53 lose precision.
- Daylight-saving: non-existent spring-forward wall times are skipped, not shifted.
- Per-node `OUTCOME_UNKNOWN` requires operator action (inspect, then re-run); there is no
  "mark resolved" operation in v1.
- The global running-execution limit serializes execution _starts_ through one advisory lock;
  starts are short transactions, but this bounds start throughput on very large deployments.
- `internal/app` and the `cmd/*` mains are not covered by Go tests; they are exercised by the
  compose-based end-to-end and resilience suites.
- Load and benchmark numbers were not produced in this pass.
