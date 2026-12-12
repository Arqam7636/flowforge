# FlowForge execution engine (Go)

The execution plane: four independently runnable binaries built from one Go module
(`flowforge/services/engine`, Go 1.27.5).

| Binary | Role | Ops port |
| ------ | ---- | -------- |
| `migrate` | One-shot schema migrator (`up`, `status`, `down-to <v>`), goose + PostgreSQL session advisory lock | – |
| `orchestrator` | Outbox relay, `ff:orchestrator` consumer (start/advance/cancel), timers, reconciler, scheduler, retention, stats | `:9090` |
| `worker` | `ff:tasks` consumer: bounded pool, fenced leases, heartbeats, node handlers | `:9091` |
| `fixtures` | Deterministic HTTP fixture service for demos/tests/load (**test infrastructure only**) | `:8085` |

The normative behaviour is specified in
[`docs/architecture/execution-semantics.md`](../../docs/architecture/execution-semantics.md),
[`expressions.md`](../../docs/architecture/expressions.md) and
[`docs/security/credential-encryption.md`](../../docs/security/credential-encryption.md).

## Layout

```
cmd/{migrate,orchestrator,worker,fixtures}   process entry points (each long-running one has `healthcheck`)
internal/app            shared wiring (connect with retry, periodic loops, healthcheck subcommand)
internal/config         environment parsing, production/demo validation, fault-injection flags
internal/persistence    pgx pool + transaction helper; dbq/ = sqlc-generated queries (do not edit)
internal/queue          Redis Streams: groups, read, ack, XAUTOCLAIM, pending, acked-history trimming
internal/workflow       Go implementation of the workflow contract (embedded schemas, validator, cron, graph, retry/idempotency policy)
internal/expr           value expressions: parser, evaluator, conditions
internal/orchestration  every durable state transition (start, advance, timers, reconcile, claim, complete, cancel)
internal/execution      worker runtime (pool, heartbeat, outcome mapping, credential store)
internal/nodes          node handlers; httpclient/ = SSRF-safe outbound HTTP
internal/relay          transactional outbox → Redis Streams
internal/scheduler      cron schedules (multi-replica safe)
internal/maintenance    retention + gauges + stream trimming
internal/observability  slog, Prometheus metrics, OpenTelemetry tracing, /livez /readyz /metrics
internal/fixtureserver  routes of the fixture service
internal/itest          integration tests (build tag `integration`, Testcontainers)
```

## Commands

```bash
go test ./...                                   # unit tests
go test -race ./...
go test -tags integration ./internal/itest/     # needs Docker (Postgres 18.7 + Redis 8.6.10 containers)
go test -run XXX -fuzz FuzzParseTemplate -fuzztime 30s ./internal/expr/
go generate ./internal/workflow                 # copy packages/workflow-schema/schema → internal/workflow/schemadata
docker run --rm -v "$PWD/../..":/src -w /src/services/engine sqlc/sqlc:1.31.1 generate     # regenerate dbq
docker run --rm -v "$PWD/../..":/src -w /src/services/engine golangci/golangci-lint:v2.16.0 golangci-lint run ./...
docker build -f services/engine/Dockerfile -t flowforge-engine .   # from the repository root
```

`TestSchemaCopiesMatchSource` fails if the embedded schema copies drift from
`packages/workflow-schema/schema`.

## Container conventions

* Image: distroless `static-debian12:nonroot`, binaries on `PATH` as `migrate`, `orchestrator`,
  `worker`, `fixtures`; migrations at `/migrations` (`MIGRATIONS_DIR`). No default command.
* Health checks (no curl in the image): `orchestrator healthcheck`, `worker healthcheck`,
  `fixtures healthcheck` GET the local `/readyz` (`/healthz` for fixtures) on `HTTP_ADDR`
  (or `PORT` for fixtures) and exit 0/1.
* `/livez` never checks dependencies (no restart loops during a Postgres/Redis blip);
  `/readyz` checks Postgres and Redis.
* SIGTERM: orchestrator stops loops and waits up to `ENGINE_SHUTDOWN_GRACE`; the worker stops
  reading, drains in-flight attempts for the grace period, then abandons the rest to lease
  recovery.

## Environment variables

Durations use Go syntax (`500ms`, `30s`, `1h`). Invalid values abort start-up with a message
naming the variable.

### Common

| Variable | Default | Meaning |
| -------- | ------- | ------- |
| `FLOWFORGE_ENV` | `development` | `development`, `test`, `production` or `demo`. `production`/`demo` refuse known development secrets and fault injection. |
| `DATABASE_URL` | – (required) | PostgreSQL URL. Use `sslmode=verify-full` for remote databases. |
| `DATABASE_MAX_CONNS` | `10` | Pool size per process. |
| `REDIS_URL` | – (required except `migrate`) | `redis://` or `rediss://` URL. |
| `HTTP_ADDR` | `:9090` / `:9091` | Ops server (health + metrics). |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`. |
| `LOG_FORMAT` | `text` (`json` in production/demo) | Log encoding. |
| `ENGINE_INSTANCE_ID` | `<binary>-<host>-<random>` | Consumer name / lease owner. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | – | e.g. `http://otel-collector:4318`; tracing export is off when unset. |
| `OTEL_SERVICE_NAME` | `flowforge-<binary>` | |
| `FLOWFORGE_ENCRYPTION_KEYS` | – (required for worker) | `keyId:base64(32 bytes)[,…]`. |
| `FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID` | – (required for worker) | Must be in the keyring. |
| `MIGRATIONS_DIR` | `/migrations` | `migrate` only. `MIGRATE_ALLOW_DOWN=true` is required for `down-to` in production. |

### Orchestrator

| Variable | Default | Meaning |
| -------- | ------- | ------- |
| `ENGINE_TIMER_INTERVAL` | `500ms` | Retry/delay/deadline/queue-expiry scan interval. |
| `ENGINE_RECONCILE_INTERVAL` | `5s` | Reconciler interval. |
| `ENGINE_REDISPATCH_AFTER` | `10s` | Age after which QUEUED executions are started directly and READY nodes are redispatched. |
| `ENGINE_STALL_AFTER` | `30s` | Active executions without progress for this long are re-advanced. |
| `ENGINE_OUTBOX_POLL_INTERVAL` | `1s` | Relay polling fallback (LISTEN/NOTIFY wakes it sooner). |
| `ENGINE_OUTBOX_BATCH_SIZE` | `100` | Rows per relay batch. |
| `ENGINE_OUTBOX_CLAIM_TIMEOUT` | `30s` | Relay claim lifetime (republish after a crash). |
| `ENGINE_SCHEDULER_INTERVAL` | `1s` | Scheduler tick. |
| `ENGINE_SCHEDULE_GRACE` | `1m` | Lateness after which an occurrence counts as missed. |
| `ENGINE_ORCHESTRATOR_CONCURRENCY` | `8` | Parallel orchestrator message handlers per process. |
| `ENGINE_GLOBAL_MAX_RUNNING_EXECUTIONS` | `500` | Global running-execution limit (exact across replicas). |
| `ENGINE_MAX_PARALLEL_NODES_PER_EXECUTION` | `8` | Cap on `settings.maxParallelNodes`. |
| `EXECUTION_MAX_QUEUE_WAIT` | `1h` | Used by the scheduler when creating executions (API uses the same name). |
| `WORKFLOW_MAX_NODES` / `WORKFLOW_MAX_EDGES` | `100` / `200` | Limits re-checked by the engine at start. |
| `ENGINE_MAX_DELIVERIES` | `10` | Deliveries before a stream message is dead-lettered. |
| `ENGINE_CLAIM_IDLE` | `1m` | `XAUTOCLAIM` min-idle for abandoned stream entries (also used by the worker). |
| `ENGINE_STATS_INTERVAL` | `15s` | Gauge refresh + stream trimming. |
| `ENGINE_STREAM_RETENTION` | `24h` | Acknowledged stream history kept before trimming. |
| `ENGINE_RETENTION_DAYS` | `30` | Terminal execution retention. |
| `ENGINE_RETENTION_HOURS` | – | Overrides `ENGINE_RETENTION_DAYS` (the demo uses `24`). |
| `AUDIT_RETENTION_DAYS` | `365` | Audit-log retention (`ENGINE_AUDIT_RETENTION_DAYS` is accepted as a fallback). |
| `ENGINE_RETENTION_INTERVAL` | `10m` | Retention job interval. |
| `ENGINE_OUTBOX_RETENTION` | `24h` | Published outbox rows. |
| `ENGINE_WEBHOOK_DELIVERY_RETENTION` | `24h` | Webhook replay records. |
| `ENGINE_DEAD_LETTER_RETENTION_DAYS` | `30` | Dead letters. |

### Worker

| Variable | Default | Meaning |
| -------- | ------- | ------- |
| `WORKER_CONCURRENCY` | `16` | Concurrent node attempts per process. |
| `ENGINE_LEASE_DURATION` | `30s` | Task lease. |
| `ENGINE_HEARTBEAT_INTERVAL` | `10s` | Lease renewal (must be ≤ half the lease). |
| `ENGINE_WORKSPACE_MAX_RUNNING_NODES` | `50` | Distributed per-workspace limit enforced in the claim transaction. |
| `ENGINE_MAX_OUTPUT_BYTES` | `262144` | Node output limit. |
| `ENGINE_SHUTDOWN_GRACE` | `25s` | Drain time on SIGTERM. |
| `ENGINE_HTTP_ALLOWED_HOSTS` | – | Exact host names that may resolve to private/loopback addresses (dev: `fixtures`). Metadata/link-local stay blocked. |
| `ENGINE_HTTP_ALLOWLIST_ONLY` | `false` | Only allowlisted hosts are reachable at all (forced on in demo). Error code `destination-not-allowed`. |
| `ENGINE_HTTP_MAX_RESPONSE_BYTES` | `1048576` | Response size cap. |
| `ENGINE_HTTP_DNS_TIMEOUT` / `_CONNECT_TIMEOUT` / `_TLS_TIMEOUT` / `_RESPONSE_HEADER_TIMEOUT` | `2s` / `5s` / `5s` / `30s` | Outbound timeouts (the node timeout bounds the whole request). |
| `ENGINE_SMTP_HOST` / `_PORT` / `_USERNAME` / `_PASSWORD` / `_FROM` / `_TLS` | – / `1025` / – / – / `FlowForge <no-reply@flowforge.localhost>` / `none` | Default SMTP transport (`_TLS`: `none`, `starttls`, `tls`). |
| `ENGINE_EMAIL_DISABLED` | `false` | Permanent `email-disabled` error, no SMTP connection (forced on in demo). |
| `ENGINE_EMAIL_RATE_LIMIT_PER_HOUR` | `100` | Per-workspace email attempts per hour (`0` = unlimited). |

### Demo profile (`FLOWFORGE_ENV=demo`)

Forces `ENGINE_HTTP_ALLOWLIST_ONLY=true` and `ENGINE_EMAIL_DISABLED=true`, uses JSON logs,
applies production secret checks, rejects fault injection, and caps delay nodes at
`ENGINE_DEMO_MAX_DELAY` (default `5m`; longer delays fail with `delay-too-long`). Combine with
`ENGINE_RETENTION_HOURS=24`.

### Fault injection (resilience tests only)

`ENGINE_FAULT_INJECTION` — comma-separated; refused when `FLOWFORGE_ENV` is `production` or
`demo`; a loud warning is logged otherwise.

| Fault | Effect |
| ----- | ------ |
| `worker.crash_after_commit_before_ack` | Worker `os.Exit(3)` right after the first completion transaction commits, before `XACK`. |
| `relay.crash_after_publish_before_mark` | Orchestrator `os.Exit(3)` after `XADD`, before marking the outbox rows published. |
| `worker.stall_before_complete=<duration>` | The first completion after start sleeps (heartbeats already stopped) before the fenced write; the lease expires, the node is recovered and retried, and the late result is discarded. Log message: `stale_result_discarded`. |

## Scheduling

* Five-field cron (numbers, `*`, ranges, steps, lists) in an IANA timezone; names and macros
  are rejected by both validators. tzdata is embedded in the binary.
* Daylight saving: wall-clock times that do not exist on a spring-forward day are **skipped**;
  on a fall-back day each wall-clock time fires **once** (the repeated hour does not fire
  again). Covered by `TestScheduleDST`.
* Missed runs (downtime longer than `ENGINE_SCHEDULE_GRACE`): `skip` executes nothing for the
  missed window; `catch_up_one` executes exactly one execution for the most recent missed
  occurrence. Never more than one execution per firing pass.
* Multi-replica safety: due rows are claimed `FOR UPDATE SKIP LOCKED`, and occurrences are
  unique on `(schedule_id, fire_at)`.
* Planning: the scheduler owns `next_fire_at`. When the API changes a schedule it must set
  `next_fire_at = NULL`, `last_error = NULL` and bump `config_version`; a plan computed for an
  older `config_version` is discarded. A schedule whose expression cannot be planned keeps
  `last_error` set and is not retried until changed.

## Stream retention

Entries are added without `MAXLEN`. The stats loop trims each stream with `XTRIM MINID ~` below
min(lowest pending id, group last-delivered id, now − `ENGINE_STREAM_RETENTION`), so only
acknowledged history is removed. Even if Redis data is lost entirely, the reconciler rebuilds
the needed messages from PostgreSQL state.

## Fixture service endpoints

`GET /healthz`, `GET /customers/{id}`, `GET /flaky?key=K&failures=N` (503 + `Retry-After: 1`
for the first N calls per key), `POST /flaky/reset` (also resets `/sequence`), `ANY /status/{code}`,
`GET /slow?ms=N`, `ANY /echo` (Authorization/X-Api-Key are echoed only as `[present]`),
`ANY /sequence?key=K[&ms=N]` (counts first, then waits), `GET /sequence/count?key=K`,
`GET /a`, `/b`, `/c`.
