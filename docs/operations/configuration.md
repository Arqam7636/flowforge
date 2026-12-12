# Configuration reference

Every FlowForge process is configured only through environment variables. This page lists all
of them, taken from the code that parses them:

- API: `EnvSchema` and `loadConfig()` in [`apps/api/src/config/config.ts`](../../apps/api/src/config/config.ts),
  plus two variables read directly by the seed CLI
  ([`apps/api/src/cli/seed.ts`](../../apps/api/src/cli/seed.ts)).
- Engine (orchestrator, worker, migrate): `Load()` and `productionProblems()` in
  [`services/engine/internal/config/config.go`](../../services/engine/internal/config/config.go),
  plus `MIGRATIONS_DIR` / `MIGRATE_ALLOW_DOWN` read by
  [`services/engine/cmd/migrate/main.go`](../../services/engine/cmd/migrate/main.go).

`services/engine/README.md` and `apps/api/README.md` carry the same tables in shorter form. If
they disagree with this page, the code is authoritative.

## How values are parsed

| Aspect       | API                                                                                                        | Engine                                                                                              |
| ------------ | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Empty values | Dropped before validation (`loadConfig`: "Compose passes unset optional variables as empty strings")       | Whitespace-only values count as unset (`loader.str`)                                                |
| Numbers      | `z.coerce.number().int()` with `min`/`max` where listed                                                    | `loader.integer(key, def, min, max)`                                                                |
| Durations    | Integer seconds (`*_SECONDS` names)                                                                        | Go duration syntax (`500ms`, `30s`, `1h`) via `loader.duration(key, def, min, max)`                 |
| Booleans     | `true` / `false` / `1` / `0`                                                                               | anything `strconv.ParseBool` accepts                                                                |
| Failure      | All problems are collected into one `ConfigError`; `main.ts` prints it and exits with **78** (`EX_CONFIG`) | All problems are joined into one `invalid configuration: …` error; the binary prints it and exits 1 |

Out-of-range values are errors, not silently clamped.

## API (`apps/api`)

| Variable                                    | Default                                                                                         | Range / format                                                           | Meaning                                                                                                       |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `FLOWFORGE_ENV`                             | `development`                                                                                   | `development`, `test`, `production`, `demo`                              | `production` and `demo` both set `production=true` (safety checks, `Secure` `__Host-ff_session` cookie, HSTS) |
| `PORT` / `HOST`                             | `3000` / `0.0.0.0`                                                                              | 1–65535                                                                  | Public HTTP listener                                                                                          |
| `METRICS_PORT`                              | `9464`                                                                                          | 0–65535; `0` disables                                                    | Separate internal Prometheus listener (`main.ts`)                                                             |
| `DATABASE_URL`                              | required                                                                                        | non-empty                                                                | PostgreSQL URL                                                                                                |
| `DATABASE_POOL_MAX`                         | `20`                                                                                            | 1–200                                                                    | `pg.Pool` size (`DatabaseService`; connect timeout 5 s, statement timeout 15 s)                               |
| `REDIS_URL`                                 | required                                                                                        | non-empty                                                                | Redis URL (`rediss://` for TLS)                                                                               |
| `PUBLIC_BASE_URL`                           | `http://localhost:8080`                                                                         | URL                                                                      | Public origin; first entry of `allowedOrigins` for the Origin check in `AuthGuard.checkOrigin`                |
| `CORS_ALLOWED_ORIGINS`                      | empty                                                                                           | comma list; `*` rejected in every environment                            | Extra credentialed CORS origins                                                                               |
| `TRUST_PROXY`                               | `false`                                                                                         | bool                                                                     | Trust `X-Forwarded-*` (Fastify `trustProxy`)                                                                  |
| `SESSION_SECRET`                            | required                                                                                        | ≥ 32 chars                                                               | HMAC key for CSRF tokens (`csrfTokenFor` in `common/crypto.ts`)                                               |
| `SESSION_IDLE_TIMEOUT_SECONDS`              | `43200`                                                                                         | positive int                                                             | Sliding idle timeout                                                                                          |
| `SESSION_ABSOLUTE_TIMEOUT_SECONDS`          | `604800`                                                                                        | positive int                                                             | Absolute session lifetime                                                                                     |
| `FLOWFORGE_ENCRYPTION_KEYS`                 | required                                                                                        | `keyId:base64(32 bytes)[,…]`, ids `^[A-Za-z0-9_-]{1,32}$`, no duplicates | Keyring (`parseKeyring`)                                                                                      |
| `FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID`        | required                                                                                        | must be in the keyring                                                   | Key for new encryptions                                                                                       |
| `SMTP_URL`                                  | unset                                                                                           | required when `production`                                               | Transactional mail (password reset, invitations)                                                              |
| `SMTP_FROM`                                 | `FlowForge <no-reply@flowforge.local>`                                                          | string                                                                   | Sender                                                                                                        |
| `ARGON2_MEMORY_KIB`                         | `19456`                                                                                         | ≥ 19456                                                                  | Argon2id memory cost                                                                                          |
| `ARGON2_ITERATIONS`                         | `2`                                                                                             | ≥ 2                                                                      | Argon2id time cost                                                                                            |
| `ARGON2_PARALLELISM`                        | `1`                                                                                             | ≥ 1                                                                      | Argon2id lanes                                                                                                |
| `RATE_LIMIT_GLOBAL_PER_MINUTE`              | `600`                                                                                           | ≥ 1                                                                      | Per-IP limit on all routes (`@fastify/rate-limit`, Redis-backed, `skipOnError: true`)                         |
| `RATE_LIMIT_AUTH_PER_15_MIN`                | `20`                                                                                            | ≥ 1                                                                      | Per-IP auth attempts                                                                                          |
| `RATE_LIMIT_WEBHOOK_PER_MINUTE`             | `120`                                                                                           | ≥ 1                                                                      | Per webhook endpoint                                                                                          |
| `RATE_LIMIT_EXECUTIONS_PER_MINUTE`          | `120`                                                                                           | ≥ 1                                                                      | Manual runs + re-runs per workspace (`ExecutionsService.assertCreationAllowed`)                               |
| `WORKFLOW_MAX_NODES` / `WORKFLOW_MAX_EDGES` | `100` / `200`                                                                                   | 2–500 / 1–1000                                                           | Validation limits                                                                                             |
| `EXECUTION_MAX_INPUT_BYTES`                 | `262144`                                                                                        | 1024–1048576                                                             | Manual input / webhook body size                                                                              |
| `EXECUTION_MAX_QUEUE_WAIT_SECONDS`          | `3600`                                                                                          | positive int                                                             | `queue_expires_at` of executions created by the API (`insertQueuedExecution`)                                 |
| `SSE_MAX_CONNECTIONS`                       | `1000`                                                                                          | ≥ 1                                                                      | Per-replica SSE cap (in-process counter)                                                                      |
| `SSE_MAX_CONNECTIONS_PER_USER`              | `20`                                                                                            | ≥ 1                                                                      | Per-replica, per-user cap                                                                                     |
| `SSE_MAX_LIFETIME_SECONDS`                  | `1800`                                                                                          | positive int                                                             | Stream closed after this; `EventSource` resumes with `Last-Event-ID`                                          |
| `SSE_HEARTBEAT_SECONDS`                     | `15`                                                                                            | positive int                                                             | Heartbeat interval                                                                                            |
| `SSE_SESSION_RECHECK_SECONDS`               | `60`                                                                                            | positive int                                                             | Open streams re-validate their session                                                                        |
| `OTEL_EXPORTER_OTLP_ENDPOINT`               | unset                                                                                           | URL                                                                      | Tracing on when set (`instrumentation.ts`)                                                                    |
| `OTEL_SERVICE_NAME`                         | `flowforge-api`                                                                                 | string                                                                   | `service.name`                                                                                                |
| `LOG_LEVEL`                                 | `info`                                                                                          | `fatal`…`trace`, `silent`                                                | pino level                                                                                                    |
| `FLOWFORGE_SEED_DEMO`                       | `false`                                                                                         | bool; rejected when `production`                                         | Must be `true` for the seed CLI                                                                               |
| `DEMO_MAX_CONCURRENT_EXECUTIONS`            | `2`                                                                                             | 1–100                                                                    | Demo guest workspace concurrency                                                                              |
| `DEMO_MAX_EXECUTIONS_PER_HOUR`              | `30`                                                                                            | ≥ 1                                                                      | Demo hourly quota per workspace                                                                               |
| `DEMO_ACCOUNT_TTL_HOURS`                    | `24`                                                                                            | ≥ 1                                                                      | Guest age for `demo:cleanup`                                                                                  |
| `DEMO_SHOWCASE_WORKSPACE_SLUG`              | `showcase`                                                                                      | string                                                                   | Shared read-only showcase workspace                                                                           |
| `FLOWFORGE_EXAMPLES_DIR`                    | repo `examples/workflows`; the API image sets `/app/examples/workflows` (`apps/api/Dockerfile`) | path                                                                     | Seed source (read in `cli/seed.ts`, not validated by `EnvSchema`)                                             |
| `FLOWFORGE_SEED_RUN_EXAMPLES`               | runs unless exactly `false`                                                                     | string                                                                   | Seed starts one execution per manual example (`cli/seed.ts`)                                                  |

### API production rules (`loadConfig`, when `FLOWFORGE_ENV` is `production` or `demo`)

1. `SESSION_SECRET` must not be in `KNOWN_DEV_SECRETS` and must contain at least 10 distinct
   characters.
2. No keyring entry may be a published development key; every key must contain at least 8
   distinct byte values.
3. `PUBLIC_BASE_URL` must start with `https://`.
4. `SMTP_URL` must be set (also in `demo`).
5. `FLOWFORGE_SEED_DEMO=true` is rejected when `FLOWFORGE_ENV=production` (allowed in `demo`).

`CORS_ALLOWED_ORIGINS` containing `*` and an active key id missing from the keyring are rejected
in every environment.

## Engine (`services/engine`)

### Common to all binaries

| Variable                             | Default                               | Range                                                       | Meaning                                                               |
| ------------------------------------ | ------------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------- |
| `FLOWFORGE_ENV`                      | `development`                         | `development`, `test`, `production`, `demo`                 |                                                                       |
| `DATABASE_URL`                       | required (not for `fixtures`)         |                                                             | PostgreSQL URL                                                        |
| `DATABASE_MAX_CONNS`                 | `10`                                  | 2–500                                                       | pgx pool size per process (`persistence.Open`)                        |
| `REDIS_URL`                          | required except `migrate`             |                                                             | Parsed by `redis.ParseURL` (`queue.Connect`); `rediss://` enables TLS |
| `HTTP_ADDR`                          | `:9090` orchestrator, `:9091` worker  |                                                             | Ops server: `/livez`, `/readyz`, `/metrics`                           |
| `LOG_LEVEL`                          | `info`                                | `debug`, `info`, `warn`, `error` (others fall back to info) |                                                                       |
| `LOG_FORMAT`                         | `text`; `json` in `production`/`demo` | `json` or anything else = text                              |                                                                       |
| `ENGINE_INSTANCE_ID`                 | `<binary>-<hostname>-<8 hex>`         |                                                             | Stream consumer name, lease owner, relay id                           |
| `OTEL_EXPORTER_OTLP_ENDPOINT`        | unset                                 |                                                             | `/v1/traces` is appended (`SetupTracing`)                             |
| `OTEL_SERVICE_NAME`                  | `flowforge-<binary>`                  |                                                             |                                                                       |
| `FLOWFORGE_ENCRYPTION_KEYS`          | required for `worker`                 | `keyId:base64(32 bytes)`                                    | Parsed by `credentials.ParseKeyring` in `cmd/worker`                  |
| `FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID` | required for `worker`                 | must be in the keyring                                      |                                                                       |
| `ENGINE_FAULT_INJECTION`             | unset                                 | see below                                                   | Test-only; refused in `production`/`demo`                             |
| `MIGRATIONS_DIR`                     | `/migrations`                         |                                                             | `migrate` only (`cmd/migrate/main.go`)                                |
| `MIGRATE_ALLOW_DOWN`                 | unset                                 | `true`                                                      | Required for `migrate down-to` when `FLOWFORGE_ENV=production`        |

### Orchestrator

| Variable                                    | Default       | Range          | Meaning                                                                         |
| ------------------------------------------- | ------------- | -------------- | ------------------------------------------------------------------------------- |
| `ENGINE_TIMER_INTERVAL`                     | `500ms`       | 50ms–1m        | `RunTimers` loop (retries, delays, deadlines, queue expiry)                     |
| `ENGINE_RECONCILE_INTERVAL`                 | `5s`          | 100ms–10m      | `Reconcile` loop                                                                |
| `ENGINE_REDISPATCH_AFTER`                   | `10s`         | 100ms–1h       | Stale QUEUED started directly; READY nodes redispatched at most once per window |
| `ENGINE_STALL_AFTER`                        | `30s`         | 100ms–1h       | Active executions without progress are re-advanced                              |
| `ENGINE_OUTBOX_POLL_INTERVAL`               | `1s`          | 10ms–1m        | Relay polling fallback (NOTIFY wakes it earlier)                                |
| `ENGINE_OUTBOX_BATCH_SIZE`                  | `100`         | 1–1000         | Rows per relay claim                                                            |
| `ENGINE_OUTBOX_CLAIM_TIMEOUT`               | `30s`         | 1s–10m         | `claimed_until` lifetime; a crashed relay's batch is republished after it       |
| `ENGINE_SCHEDULER_INTERVAL`                 | `1s`          | 50ms–1m        | Scheduler tick                                                                  |
| `ENGINE_SCHEDULE_GRACE`                     | `1m`          | 1s–24h         | Lateness after which an occurrence counts as missed                             |
| `ENGINE_ORCHESTRATOR_CONCURRENCY`           | `8`           | 1–256          | Parallel `ff:orchestrator` handlers per process                                 |
| `ENGINE_GLOBAL_MAX_RUNNING_EXECUTIONS`      | `500`         | 1–1,000,000    | Global RUNNING/CANCELLING limit, checked in `start()`                           |
| `ENGINE_MAX_PARALLEL_NODES_PER_EXECUTION`   | `8`           | 1–64           | Cap on `settings.maxParallelNodes`                                              |
| `EXECUTION_MAX_QUEUE_WAIT`                  | `1h`          | 1s–7d          | `queue_expires_at` for executions the **scheduler** creates (`CreateExecution`) |
| `WORKFLOW_MAX_NODES` / `WORKFLOW_MAX_EDGES` | `100` / `200` | 2–500 / 1–1000 | Re-checked when a version is parsed at start                                    |
| `ENGINE_MAX_DELIVERIES`                     | `10`          | 1–1000         | Deliveries before a stream entry is dead-lettered (also used by the worker)     |
| `ENGINE_CLAIM_IDLE`                         | `1m`          | 100ms–1h       | `XAUTOCLAIM` min-idle (also used by the worker)                                 |
| `ENGINE_STATS_INTERVAL`                     | `15s`         | 100ms–10m      | `RefreshStats`: gauges + stream trimming                                        |
| `ENGINE_STREAM_RETENTION`                   | `24h`         | 1m–30d         | Acknowledged stream history kept (`TrimAcked`)                                  |
| `ENGINE_RETENTION_DAYS`                     | `30`          | 1–3650         | Terminal execution retention                                                    |
| `ENGINE_RETENTION_HOURS`                    | unset         | 0–87600        | Overrides the days value when > 0                                               |
| `AUDIT_RETENTION_DAYS`                      | `365`         | 1–3650         | Falls back to `ENGINE_AUDIT_RETENTION_DAYS`                                     |
| `ENGINE_RETENTION_INTERVAL`                 | `10m`         | 1s–24h         | Retention job interval                                                          |
| `ENGINE_OUTBOX_RETENTION`                   | `24h`         | 1m–30d         | Published outbox rows                                                           |
| `ENGINE_WEBHOOK_DELIVERY_RETENTION`         | `24h`         | 10m–30d        | Webhook replay-protection rows                                                  |
| `ENGINE_DEAD_LETTER_RETENTION_DAYS`         | `30`          | 1–3650         | `queue_dead_letters` rows                                                       |
| `ENGINE_SHUTDOWN_GRACE`                     | `25s`         | 0–10m          | Orchestrator: wait for loops on SIGTERM; worker: drain time                     |

### Worker

| Variable                              | Default                                    | Range                     | Meaning                                                                                   |
| ------------------------------------- | ------------------------------------------ | ------------------------- | ----------------------------------------------------------------------------------------- |
| `WORKER_CONCURRENCY`                  | `16`                                       | 1–1024                    | Concurrent node attempts per process                                                      |
| `ENGINE_LEASE_DURATION`               | `30s`                                      | 1s–1h                     | Task lease                                                                                |
| `ENGINE_HEARTBEAT_INTERVAL`           | `10s`                                      | 100ms–30m                 | Lease renewal; **must be ≤ half the lease** (`Load` rejects otherwise)                    |
| `ENGINE_WORKSPACE_MAX_RUNNING_NODES`  | `50`                                       | 1–100000                  | Per-workspace RUNNING node limit, counted in `ClaimNode`                                  |
| `ENGINE_MAX_OUTPUT_BYTES`             | `262144`                                   | 1024–1048576              | Node output limit                                                                         |
| `ENGINE_HTTP_ALLOWED_HOSTS`           | empty                                      | comma list                | Hosts allowed to resolve to private ranges; `localhost`/`fixtures` rejected in production |
| `ENGINE_HTTP_ALLOWLIST_ONLY`          | `false`                                    | bool                      | Only allowlisted hosts reachable (forced in demo)                                         |
| `ENGINE_HTTP_MAX_RESPONSE_BYTES`      | `1048576`                                  | 1024–5242880              | Response size cap                                                                         |
| `ENGINE_HTTP_DNS_TIMEOUT`             | `2s`                                       | 100ms–1m                  |                                                                                           |
| `ENGINE_HTTP_CONNECT_TIMEOUT`         | `5s`                                       | 100ms–1m                  |                                                                                           |
| `ENGINE_HTTP_TLS_TIMEOUT`             | `5s`                                       | 100ms–1m                  |                                                                                           |
| `ENGINE_HTTP_RESPONSE_HEADER_TIMEOUT` | `30s`                                      | 100ms–5m                  |                                                                                           |
| `ENGINE_SMTP_HOST`                    | empty                                      |                           | Default SMTP server for email nodes                                                       |
| `ENGINE_SMTP_PORT`                    | `1025`                                     | 1–65535                   |                                                                                           |
| `ENGINE_SMTP_USERNAME` / `_PASSWORD`  | empty                                      |                           |                                                                                           |
| `ENGINE_SMTP_FROM`                    | `FlowForge <no-reply@flowforge.localhost>` |                           |                                                                                           |
| `ENGINE_SMTP_TLS`                     | `none`                                     | `none`, `starttls`, `tls` | Transport security for the default SMTP server                                            |
| `ENGINE_EMAIL_DISABLED`               | `false`                                    | bool                      | Email nodes fail with `email-disabled` (forced in demo)                                   |
| `ENGINE_EMAIL_RATE_LIMIT_PER_HOUR`    | `100`                                      | 0–1,000,000               | Per-workspace email attempts per hour; `0` = unlimited                                    |
| `ENGINE_DEMO_MAX_DELAY`               | `5m`                                       | 1s–24h                    | Delay-node cap, applied only when `FLOWFORGE_ENV=demo` (`app.EngineConfig`)               |

`ENGINE_FAULT_INJECTION` accepts `worker.crash_after_commit_before_ack`,
`relay.crash_after_publish_before_mark` and `worker.stall_before_complete=<duration>`
(`parseFaults`). It exists for `tests/resilience` only.

### Engine production rules (`productionProblems`, when `FLOWFORGE_ENV` is `production` or `demo`)

1. `FLOWFORGE_ENCRYPTION_KEYS` must not contain any value in `developmentKeys`.
2. The password embedded in `DATABASE_URL` / `REDIS_URL` must not be in
   `knownDevelopmentPasswords`. Note: that list contains `flowforge_dev_password` (underscores).
   The development compose password is `flowforge-dev-password` (hyphens), so this check does
   **not** catch it.
3. Worker in `production`: `ENGINE_HTTP_ALLOWED_HOSTS` must not contain `localhost` or `fixtures`.
4. `ENGINE_SMTP_PASSWORD` must not be a known development password.
5. `ENGINE_FAULT_INJECTION` must be unset.

In `demo`, `Load` also forces `ENGINE_HTTP_ALLOWLIST_ONLY=true` and `ENGINE_EMAIL_DISABLED=true`.

## Shared variables and name differences

| Concept          | API                                                                                           | Engine                                                         |
| ---------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Keyring          | `FLOWFORGE_ENCRYPTION_KEYS`, `FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID` (same values on both sides) | same names                                                     |
| Queue-wait limit | `EXECUTION_MAX_QUEUE_WAIT_SECONDS` (integer seconds; manual, re-run, webhook executions)      | `EXECUTION_MAX_QUEUE_WAIT` (Go duration; scheduled executions) |
| Pool size        | `DATABASE_POOL_MAX` (default 20)                                                              | `DATABASE_MAX_CONNS` (default 10)                              |
| Workflow limits  | `WORKFLOW_MAX_NODES/EDGES` (validate on save/publish)                                         | same names (re-validate at start)                              |
| Outgoing mail    | `SMTP_URL`, `SMTP_FROM` (account email)                                                       | `ENGINE_SMTP_*` (email nodes)                                  |

Keep the paired values equal. The queue-wait limit has to be set twice, once in each unit.

## What `compose.production.yaml` passes through

Compose passes only the variables listed in each service's `environment:` block. In
[`compose.production.yaml`](../../compose.production.yaml):

- **All engine services and the API** (`x-common-env`): `FLOWFORGE_ENV` (fixed to
  `production`), `DATABASE_URL`, `REDIS_URL`, `FLOWFORGE_ENCRYPTION_KEYS`,
  `FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID`, `OTEL_EXPORTER_OTLP_ENDPOINT`.
- **orchestrator**: plus `HTTP_ADDR`, `OTEL_SERVICE_NAME`.
- **worker**: plus `HTTP_ADDR`, `OTEL_SERVICE_NAME`, `WORKER_CONCURRENCY`,
  `ENGINE_HTTP_ALLOWED_HOSTS`, `ENGINE_SMTP_HOST`, `ENGINE_SMTP_PORT` (default `465`),
  `ENGINE_SMTP_USERNAME`, `ENGINE_SMTP_PASSWORD`, `ENGINE_SMTP_FROM`.
- **api**: plus `PORT`, `METRICS_PORT`, `PUBLIC_BASE_URL`, `SESSION_SECRET`, `SMTP_URL`,
  `SMTP_FROM`, `TRUST_PROXY`, `FLOWFORGE_SEED_DEMO` (`false`), `OTEL_SERVICE_NAME`.

Anything else, such as `ENGINE_SMTP_TLS`, `ENGINE_LEASE_DURATION`, `DATABASE_MAX_CONNS` or
`RATE_LIMIT_*`, keeps its code default even if it is present in `.env.production`. This matters
for `ENGINE_SMTP_TLS`. The compose default port is `465` (implicit TLS), but the code default
for `ENGINE_SMTP_TLS` is `none`, so email nodes would open a plaintext session to a TLS port. To
change any of these, add a compose override file and pass both files on every command:

```yaml
# compose.production.override.yaml (example, not shipped)
services:
  worker:
    environment:
      ENGINE_SMTP_TLS: tls # or starttls with port 587
      ENGINE_LEASE_DURATION: 45s
      ENGINE_HEARTBEAT_INTERVAL: 15s
      DATABASE_MAX_CONNS: '10'
  orchestrator:
    environment:
      ENGINE_RETENTION_DAYS: '14'
  api:
    environment:
      RATE_LIMIT_EXECUTIONS_PER_MINUTE: '300'
      EXECUTION_MAX_QUEUE_WAIT_SECONDS: '7200'
```

```bash
docker compose -f compose.production.yaml -f compose.production.override.yaml \
  --env-file .env.production up -d --wait
```

## Resource limits and how to change them

| Limit                            | Default | Where it is set                                                                  | How an operator changes it                                                                    |
| -------------------------------- | ------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Running executions per workspace | 20      | `workspaces.max_concurrent_executions` (00001 migration; CHECK 1–10000)          | `PATCH /api/v1/workspaces/{id}` with `maxConcurrentExecutions` (owner/admin; refused in demo) |
| Running executions globally      | 500     | `ENGINE_GLOBAL_MAX_RUNNING_EXECUTIONS`                                           | env var on the orchestrator (override file)                                                   |
| Parallel nodes per execution     | 8       | `settings.maxParallelNodes`, capped by `ENGINE_MAX_PARALLEL_NODES_PER_EXECUTION` | workflow settings + orchestrator env                                                          |
| Running nodes per workspace      | 50      | `ENGINE_WORKSPACE_MAX_RUNNING_NODES`                                             | worker env                                                                                    |
| Worker slots per process         | 16      | `WORKER_CONCURRENCY`                                                             | `.env.production` (passed through)                                                            |
| Nodes / edges per workflow       | 100/200 | `WORKFLOW_MAX_NODES/EDGES`                                                       | both API and engine                                                                           |
| Trigger input, node output       | 256 KiB | `EXECUTION_MAX_INPUT_BYTES`, `ENGINE_MAX_OUTPUT_BYTES`                           | API env, worker env                                                                           |
| Queue wait before `TIMED_OUT`    | 1 h     | `EXECUTION_MAX_QUEUE_WAIT_SECONDS` / `EXECUTION_MAX_QUEUE_WAIT`                  | both                                                                                          |

The authoritative semantic list is
[execution-semantics.md §10](../architecture/execution-semantics.md#10-limits-defaults-operator-configurable).
Where each limit is enforced is described in [scaling.md](scaling.md).

Container CPU and memory caps live in `deploy.resources.limits` in `compose.production.yaml`
(see the table in [deployment.md](deployment.md#resource-limits)). Change them in an override
file. Raising `WORKER_CONCURRENCY` without raising the worker's 512 MiB / 1 CPU limit only
increases contention.

## Demo-mode variables

`FLOWFORGE_ENV=demo` activates `DEMO_*` on the API and `ENGINE_DEMO_MAX_DELAY` on the engine. It
also turns on production validation on both sides. Behaviour, deployment and residual risks are
in [demo-mode.md](demo-mode.md).
