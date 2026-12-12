# Observability

FlowForge emits three kinds of telemetry, plus one it keeps in the database:

- **Prometheus metrics** from every process.
- **Structured logs**: `log/slog` in the Go engine and pino in the API.
- **OpenTelemetry traces**, which are optional.
- **The durable execution event log** (`execution_events`, see [troubleshooting](troubleshooting.md)).

This guide covers how to start the bundled stack and what each signal means. It also lists the known gaps.

Every statement points at the code that implements it. Thresholds in the alert rules are the
repository's starting values, not tuned recommendations.

## 1. Starting the observability profile (development stack)

```bash
make up-observability
```

The `up-observability` target in the `Makefile` runs the following:

```
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 docker compose --profile observability up -d --build --wait
```

It therefore starts the normal stack with tracing export enabled. It also starts three extra services from
`compose.yaml` that only exist in the `observability` profile:

| Service          | Image                                          | Host address                             | Notes                                                                                                                                                                  |
| ---------------- | ---------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `prometheus`     | `prom/prometheus:v3.17.0`                      | `http://127.0.0.1:9095` (container 9090) | `--storage.tsdb.retention.time=7d`, `--web.enable-otlp-receiver`; config and rules mounted read-only from `infrastructure/prometheus/`                                 |
| `grafana`        | `grafana/grafana:13.3.3`                       | `http://127.0.0.1:3001` (container 3000) | Anonymous access with role `Viewer`. The admin password is the published development value `flowforge-dev-grafana`. Never expose this instance or reuse that password. |
| `otel-collector` | `otel/opentelemetry-collector-contrib:0.167.0` | not published                            | Config `infrastructure/otel/collector.yaml`                                                                                                                            |

`make down` also stops the profile (`docker compose --profile observability down`). Grafana and
Prometheus data live in the `grafanadata` and `promdata` volumes.

**Production.** `compose.production.yaml` contains **no** Prometheus, Grafana or collector. Its
`backend` network is `internal: true`, and only the Caddy `web` service publishes ports. To monitor
production, run your own Prometheus attached to that Compose network, for example in an override
file that adds a `prometheus` service on `backend`. Scrape the internal endpoints listed below.
Never publish `/metrics` through Caddy. The API serves metrics on a separate listener precisely so
they never pass the public proxy (see `apps/api/src/main.ts`).

## 2. Scrape targets

From `infrastructure/prometheus/prometheus.yml`: scrape every 10 s, evaluate rules every 15 s.

| Job              | Target                     | Endpoint                                                                                    | Source                                                           |
| ---------------- | -------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `api`            | `api:9464`                 | `GET /metrics` on `METRICS_PORT` (any other path returns 404; `METRICS_PORT=0` disables it) | `apps/api/src/main.ts`                                           |
| `orchestrator`   | `orchestrator:9090`        | `/metrics`, `/livez`, `/readyz`                                                             | `services/engine/internal/observability/server.go` (`NewServer`) |
| `worker`         | DNS SD `worker`, port 9091 | same as orchestrator. `dns_sd_configs` resolves every replica of a scaled service.          | `prometheus.yml`                                                 |
| `otel-collector` | `otel-collector:8888`      | collector self-metrics                                                                      | `collector.yaml` `service.telemetry`                             |

The `orchestrator` job uses a static target. Docker DNS resolves a static target to a single
address, so with two orchestrator replicas only one of them may be scraped. Use `dns_sd_configs`
for the orchestrator too if you scale it.

The two health endpoints answer different questions:

- **Liveness** (`/livez` engine, `/healthz` API) never checks dependencies.
- **Readiness** (`/readyz`) checks PostgreSQL and Redis and returns 503 with a `checks` map when either fails.

## 3. Metrics

### Engine (`services/engine/internal/observability/metrics.go`)

Every orchestrator and worker process registers the full set below, plus the Go and process
collectors. Some series are only _updated_ by one role:

- **(O) orchestrator only.** These are set by `Maintenance.RefreshStats` (`internal/maintenance/maintenance.go`) every `ENGINE_STATS_INTERVAL` (default 15 s). They are computed from PostgreSQL and Redis, so every orchestrator replica reports the same global value.
- **(W) worker.**
- **(O/W) both.** The series is updated by whichever process performs the action.

| Metric                                                                                                                     | Type          | Labels                | Role | Meaning / set by                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------------------- | ------------- | --------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flowforge_executions_finished_total`                                                                                      | counter       | `status`              | O    | Terminal transitions finalized by the engine (`finish`/`start` → `Engine.applyEffects`). It does **not** count `QUEUED` executions that the API cancels directly (`ExecutionsService.cancel`). |
| `flowforge_execution_duration_seconds`                                                                                     | histogram     | `status`              | O    | Start → terminal                                                                                                                                                                               |
| `flowforge_executions_active`                                                                                              | gauge         | `status`              | O    | `QUEUED`/`RUNNING`/`CANCELLING` counts (`ExecutionStatusCounts`)                                                                                                                               |
| `flowforge_node_attempts_total`                                                                                            | counter       | `node_type`, `result` | W    | One per fenced completion. `result` is the recorded state (`SUCCEEDED`, `RETRY_WAIT`, `FAILED`, `TIMED_OUT`, `OUTCOME_UNKNOWN`, `CANCELLED`).                                                  |
| `flowforge_node_duration_seconds`                                                                                          | histogram     | `node_type`           | W    | Claim → completion                                                                                                                                                                             |
| `flowforge_node_retries_total`                                                                                             | counter       | `node_type`           | W    | Completions that scheduled `RETRY_WAIT`                                                                                                                                                        |
| `flowforge_stale_results_discarded_total`                                                                                  | counter       | –                     | W    | Fenced-out completions (`CompleteNode` affected 0 rows)                                                                                                                                        |
| `flowforge_lease_recoveries_total`                                                                                         | counter       | `outcome`             | O    | `recoverLeases`; `outcome` = resulting node state                                                                                                                                              |
| `flowforge_reconciler_actions_total`                                                                                       | counter       | `action`              | O    | Only `action="redispatch"` is ever emitted (`redispatch` in `reconcile.go`)                                                                                                                    |
| `flowforge_queue_length`                                                                                                   | gauge         | `stream`              | O    | `XLEN ff:tasks` / `ff:orchestrator`                                                                                                                                                            |
| `flowforge_queue_pending_messages`                                                                                         | gauge         | `stream`              | O    | `XPENDING` count for the stream's group                                                                                                                                                        |
| `flowforge_ready_tasks`                                                                                                    | gauge         | –                     | O    | Nodes in `READY` (durable backlog)                                                                                                                                                             |
| `flowforge_oldest_ready_task_age_seconds`                                                                                  | gauge         | –                     | O    | `now − min(ready_at)` over `READY` nodes (`OldestReadyNodeAge`)                                                                                                                                |
| `flowforge_messages_handled_total`                                                                                         | counter       | `type`, `outcome`     | O/W  | Orchestrator: `ok`/`error`. Worker: `completed`/`obsolete`/`backpressure`/`error`.                                                                                                             |
| `flowforge_dead_letters_total`                                                                                             | counter       | `stream`, `reason`    | O/W  | `invalid-message`, `wrong-message-type`, `delivery-budget-exceeded`                                                                                                                            |
| `flowforge_outbox_backlog`                                                                                                 | gauge         | –                     | O    | Unpublished outbox rows                                                                                                                                                                        |
| `flowforge_outbox_oldest_unpublished_age_seconds`                                                                          | gauge         | –                     | O    | Age of the oldest unpublished row                                                                                                                                                              |
| `flowforge_outbox_published_total` / `flowforge_outbox_publish_failures_total`                                             | counter       | –                     | O    | Relay (`relay.PublishBatch`)                                                                                                                                                                   |
| `flowforge_scheduler_lag_seconds`                                                                                          | gauge         | –                     | O    | Lateness of the oldest due schedule (`SchedulerLag`). The scheduler also sets it per fire in `fireOne`.                                                                                        |
| `flowforge_schedule_fires_total`                                                                                           | counter       | `outcome`             | O    | `started`, `skipped_missed`, `skipped_no_version`, `duplicate`                                                                                                                                 |
| `flowforge_worker_slots` / `flowforge_worker_active_tasks`                                                                 | gauge         | –                     | W    | `WORKER_CONCURRENCY` / attempts currently executing                                                                                                                                            |
| `flowforge_retention_deleted_total`                                                                                        | counter       | `table`               | O    | Retention deletes                                                                                                                                                                              |
| `flowforge_db_pool_acquired_connections`, `_idle_connections`, `_max_connections`, `flowforge_db_pool_empty_acquire_total` | gauge/counter | –                     | O/W  | pgx pool statistics (`RegisterPool`)                                                                                                                                                           |

Labels never carry execution, workspace or user ids (comment in `metrics.go`).

### API (`apps/api/src/observability/metrics.service.ts`)

| Metric                                        | Labels                               | Incremented in                                                                                               |
| --------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `flowforge_api_http_requests_total`           | `method`, `route`, `status_class`    | `onResponse` hook in `apps/api/src/app.factory.ts`. Route templates only; health routes excluded.            |
| `flowforge_api_http_request_duration_seconds` | same                                 | same                                                                                                         |
| `flowforge_api_http_errors_total`             | `method`, `route`                    | same, for status ≥ 500                                                                                       |
| `flowforge_api_sse_connections`               | –                                    | `ExecutionStreamService.stream`                                                                              |
| `flowforge_api_webhook_deliveries_total`      | `outcome`                            | `webhook-ingress.controller.ts`                                                                              |
| `flowforge_api_executions_created_total`      | `trigger` (`manual`, `webhook`)      | `executions.controller.ts`, `webhook-ingress.controller.ts`                                                  |
| `flowforge_api_db_pool_connections`           | `state` (`total`, `idle`, `waiting`) | set at scrape time in `main.ts`                                                                              |
| `flowforge_api_auth_failures_total`           | `reason`                             | **declared but never incremented** (see §6)                                                                  |
| Node default metrics                          | –                                    | `collectDefaultMetrics({ prefix: 'flowforge_api_' })`, for example `flowforge_api_process_cpu_seconds_total` |

## 4. Dashboards

Dashboards are provisioned from `infrastructure/grafana/dashboards/*.json` into the Grafana folder
**FlowForge** (`infrastructure/grafana/provisioning/dashboards/flowforge.yaml`, `disableDeletion:
true`). The datasource is the provisioned `Prometheus` (uid `prometheus`). The dashboard JSON is
produced by `scripts/generate-grafana-dashboards.py`. Edit the generator rather than the JSON.

| Title (uid)                                              | Panels → PromQL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **FlowForge / API health** (`ff-api`)                    | Request rate `sum by (status_class) (rate(flowforge_api_http_requests_total[5m]))` · 5xx ratio (same expression as the alert) · latency p50/p95/p99 `histogram_quantile(q, sum by (le) (rate(flowforge_api_http_request_duration_seconds_bucket[5m])))` · slowest routes `topk(5, histogram_quantile(0.95, sum by (le, route) (…)))` · executions created by `trigger` · webhook deliveries by `outcome` · auth failures by `reason` · open SSE connections `sum(flowforge_api_sse_connections)` |
| **FlowForge / Execution engine health** (`ff-engine`)    | Active executions `sum by (status) (flowforge_executions_active)` · finished rate by `status` · execution duration p50/p95 · outbox backlog `max(flowforge_outbox_backlog)` and oldest age `max(flowforge_outbox_oldest_unpublished_age_seconds)` · outbox publish rate / failures · scheduler lag `max(flowforge_scheduler_lag_seconds)` · schedule fires by `outcome` (15 m rate) · reconciler actions by `action`                                                                             |
| **FlowForge / Queue health** (`ff-queues`)               | Stream length `max by (stream) (flowforge_queue_length)` · pending `max by (stream) (flowforge_queue_pending_messages)` · durable READY backlog `max(flowforge_ready_tasks)` · oldest READY age `max(flowforge_oldest_ready_task_age_seconds)` · messages handled by `type, outcome` · dead letters `sum by (stream, reason) (increase(flowforge_dead_letters_total[1h]))`                                                                                                                       |
| **FlowForge / Database & resources** (`ff-resources`)    | API pool by `state` · engine pool acquired / idle by `job` · `sum by (job) (rate(process_cpu_seconds_total[5m]))` · `process_resident_memory_bytes` · `go_goroutines` · retention deletions by `table`                                                                                                                                                                                                                                                                                           |
| **FlowForge / Retry & recovery activity** (`ff-retries`) | Retries by `node_type` · lease recoveries by `outcome` (15 m increase) · stale results discarded (15 m increase) · `sum by (result) (rate(flowforge_node_attempts_total{result=~"FAILED\|TIMED_OUT\|OUTCOME_UNKNOWN"}[5m]))`                                                                                                                                                                                                                                                                     |
| **FlowForge / Worker throughput** (`ff-workers`)         | Attempts by `result` and by `node_type` · node duration p95 by `node_type` · utilisation `sum(flowforge_worker_active_tasks) / clamp_min(sum(flowforge_worker_slots), 1)` · active tasks per worker · `count(up{job="worker"} == 1)`                                                                                                                                                                                                                                                             |

## 5. Alerts

All rules live in `infrastructure/prometheus/alerts.yml`, group `flowforge`. Each rule carries a
`runbook` annotation (not `runbook_url`) that points at a section of
[troubleshooting.md](troubleshooting.md).

| Alert                             | Expression                                                                                                                                        | `for` | Severity | Runbook                                                               |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | -------- | --------------------------------------------------------------------- |
| `FlowForgeApiErrorRateHigh`       | `sum(rate(flowforge_api_http_requests_total{status_class="5xx"}[5m])) / clamp_min(sum(rate(flowforge_api_http_requests_total[5m])), 1e-9) > 0.02` | 10m   | page     | [API errors](troubleshooting.md#api-errors)                           |
| `FlowForgeQueueAgeHigh`           | `max(flowforge_oldest_ready_task_age_seconds) > 120`                                                                                              | 5m    | page     | [Work is not progressing](troubleshooting.md#work-is-not-progressing) |
| `FlowForgeRepeatedWorkerRecovery` | `sum(increase(flowforge_lease_recoveries_total[15m])) > 10`                                                                                       | –     | warn     | [Workers crashing](troubleshooting.md#workers-crashing)               |
| `FlowForgeOutboxBacklogGrowing`   | `max(flowforge_outbox_oldest_unpublished_age_seconds) > 60`                                                                                       | 5m    | page     | [Redis outage](troubleshooting.md#redis-outage)                       |
| `FlowForgeSchedulerLag`           | `max(flowforge_scheduler_lag_seconds) > 120`                                                                                                      | 5m    | warn     | [Scheduler lag](troubleshooting.md#scheduler-lag)                     |
| `FlowForgeDatabaseUnreachable`    | `up{job=~"api\|orchestrator\|worker"} == 0 or absent(up{job="orchestrator"} == 1)`                                                                | 2m    | page     | [Database outage](troubleshooting.md#database-outage)                 |
| `FlowForgeDeadLetters`            | `sum(increase(flowforge_dead_letters_total[1h])) > 0`                                                                                             | –     | warn     | [Dead letters](troubleshooting.md#dead-letters)                       |

**No Alertmanager is configured.** `prometheus.yml` has `rule_files` but no `alerting:` block,
and `compose.yaml` runs no Alertmanager. Alerts are therefore only visible on the Prometheus
**Alerts** page (`http://127.0.0.1:9095/alerts`) and are never delivered. Add Alertmanager and
receivers before relying on these rules.

A caveat on `FlowForgeDatabaseUnreachable`: `up == 0` means Prometheus could not scrape the
process. It does **not** mean that readiness failed. The engine's `/metrics` endpoint keeps
serving while PostgreSQL is down, so a pure database outage does not trip this alert by itself.
Confirm with `/readyz` or the logs.

## 6. Known gaps and caveats

These come from reading the code and the dashboard JSON:

- **The auth-failures panel is always empty.** `flowforge_api_auth_failures_total` is declared in
  `metrics.service.ts` but nothing calls `authFailures.inc`.
- **API process panels are missing.** The API's default metrics are prefixed `flowforge_api_`. The
  `ff-resources` panels query un-prefixed `process_cpu_seconds_total` /
  `process_resident_memory_bytes`, so they show the engine jobs only.
- **Two orchestrators double the totals.** Orchestrator-refreshed gauges are global values, and
  every orchestrator replica reports them. `compose.production.yaml` runs `replicas: 2`, so
  `sum by (status) (flowforge_executions_active)` on `ff-engine` shows twice the real count. The
  `max(...)`-based panels and alerts are unaffected.
- **Queue age includes nodes held back on purpose.** `flowforge_oldest_ready_task_age_seconds`
  covers _all_ `READY` nodes, including ones the orchestrator deliberately holds undispatched
  (`dispatched_at IS NULL`) because an execution is at its `maxParallelNodes` limit (`advance()`
  in `orchestration/advance.go`). A wide fan-out can raise this gauge, and the
  `FlowForgeQueueAgeHigh` alert, while workers are healthy.
- **Worker gauges are empty for orchestrator-only series.** Orchestrator-only gauges without
  labels (for example `flowforge_ready_tasks`) are exported as `0` by workers. That is why the
  dashboards use `max(...)`.

## 7. Logs

### Engine (`services/engine/internal/observability/logging.go`)

`NewLogger` uses `slog` JSON (the default for `production`/`demo`) or text, and writes to stdout.
`LOG_LEVEL` and `LOG_FORMAT` select the level and encoding. Common attributes:

| Attribute                                            | Added by                                                                                      |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `service`                                            | `NewLogger` (from `OTEL_SERVICE_NAME`, default `flowforge-<binary>`)                          |
| `instance_id`                                        | `cmd/orchestrator/main.go`, `cmd/worker/main.go` (`ENGINE_INSTANCE_ID`, also the lease owner) |
| `worker_id`                                          | `execution.New`                                                                               |
| `execution_id`, `workspace_id`, `node_id`, `attempt` | per-attempt logger in `Worker.handle`, and in reconciler/consumer errors                      |
| `component`                                          | `outbox-relay`, `scheduler`, `maintenance`                                                    |

Messages worth alerting or searching on:

| Message                                                                                       | Meaning                                                                                    |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `stale_result_discarded`                                                                      | Fenced-out completion (worker lost its lease)                                              |
| `lease lost; cancelling handler`, `execution stopping; cancelling handler`                    | Heartbeat outcomes (`Worker.heartbeat`)                                                    |
| `claim failed; message left pending for redelivery`                                           | DB error while claiming                                                                    |
| `recording node result failed`                                                                | Completion transaction failed (retried 5 times, then abandoned to lease recovery)          |
| `message dead-lettered`                                                                       | Worker dead letter                                                                         |
| `read failed` / `autoclaim failed` (worker), `orchestrator stream read failed` (orchestrator) | Redis errors, including `NOGROUP` (see [troubleshooting](troubleshooting.md#redis-outage)) |
| `outbox publish failed`                                                                       | Relay backoff (`retry_in`)                                                                 |
| `reconciler action failed`, `timer advance failed`, `periodic task failed`                    | Background loop errors                                                                     |
| `node handler panicked`                                                                       | A recovered panic, recorded as permanent `internal-error`                                  |
| `FAULT INJECTION …`                                                                           | Test-only faults. Refused when `FLOWFORGE_ENV` is `production` or `demo`.                  |

Secrets, node inputs and node outputs are never logged (comment in `logging.go`). Node error
messages are sanitized strings.

### API (`apps/api/src/observability/logging.ts`)

The API uses pino through `nestjs-pino`. Request logs use an explicit serializer:

- `req: {id, method, path}`. The query string is stripped.
- `res: {statusCode}`.
- `requestId` (from `customProps`).

`/healthz` and `/readyz` are not auto-logged. `REDACT_PATHS` censors the cookie, authorization,
CSRF and signature headers, `set-cookie`, and the keys `password`, `token`, `secret`, `data`,
`key`, `ciphertext` and similar.

The request id is a well-formed caller `X-Request-Id` (8–128 characters of
`[A-Za-z0-9._:-]`); otherwise the API mints a UUID (`genReqId` in `app.factory.ts`). It is
returned in the `x-request-id` response header and in every RFC 9457 error body as `requestId`
(`ProblemError.toBody`, `apps/api/src/common/problem.ts`).

5xx errors are logged once by `ProblemFilter` as `unhandled error` with `requestId`. To find the
log line for a user report, ask for the `requestId` from the error body.

## 8. Traces

### Configuration

| Variable                      | API (`apps/api/src/instrumentation.ts`)                                                     | Engine (`internal/observability/tracing.go`) |
| ----------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Base URL; exports to `<endpoint>/v1/traces` (OTLP/HTTP). Unset means the SDK is not loaded. | Same; unset means no exporter is installed   |
| `OTEL_SERVICE_NAME`           | default `flowforge-api`                                                                     | default `flowforge-<binary>`                 |

The API is started with `node --import ./dist/instrumentation.js` (the image `CMD`). It
instruments incoming and outgoing HTTP (health routes ignored), `pg` and `ioredis`.

The engine has **no** pgx, Redis or HTTP client instrumentation. `services/engine/go.mod`
lists the `otel` SDK and the OTLP HTTP exporter only; `otelhttp` is an indirect dependency and is
not imported. The engine therefore exports only the spans it creates explicitly:

| Span                  | Where                                                 | Attributes                                                                                                               |
| --------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `outbox.publish`      | `relay.PublishBatch`                                  | –                                                                                                                        |
| `orchestrator.<type>` | `Engine.handleDelivery` (`orchestration/consumer.go`) | `flowforge.execution_id`                                                                                                 |
| `worker.node`         | `Worker.handle` (`execution/worker.go`)               | `flowforge.execution_id`, `flowforge.node_execution_id`, `flowforge.node_id`, `flowforge.node_type`, `flowforge.attempt` |

### Propagation through the outbox

```mermaid
flowchart LR
  A[API request span] -- currentTraceparent --> E[(executions.trace_parent<br/>outbox payload.traceparent)]
  E --> R[relay XADD, payload unchanged + outboxId]
  R --> O[orchestrator.execution.start<br/>link → API span]
  O -- insertOutbox TraceParent(ctx) --> D[(node.dispatch payload)]
  D --> W[worker.node<br/>link → orchestrator span]
  W -- execution.advance traceparent --> O2[orchestrator.execution.advance<br/>link → worker span]
```

1. `insertQueuedExecution` (`apps/api/src/executions/execution-writer.ts`) stores the active W3C
   `traceparent` in `executions.trace_parent` and in the `execution.start` outbox payload. The
   cancel outbox row written by `ExecutionsService.cancel` carries no `traceparent`.
2. The relay copies the payload verbatim and adds only `outboxId`.
3. Consumers start their span with `observability.LinkFrom(m.TraceParent)`. That creates a span
   **link**, not a parent/child edge, so no span stays open for the lifetime of a workflow
   (comment on `LinkFrom`).
4. Outbox rows written inside a consumer or worker transaction carry that span's context
   (`execTx.outbox` → `insertOutbox` → `observability.TraceParent(traceCtx)`). Rows written by
   the timer loop, reconciler or scheduler run without a span, so they carry no `traceparent`.

The `tracing.go` comment says spans "are still created so trace ids propagate" when no endpoint is
set. However, `SetupTracing` installs no tracer provider in that case, and OpenTelemetry's global
default is a no-op provider. Expect no `traceparent` values unless export is enabled. This is
from reading the code; it was not observed in a running system.

### Collector (`infrastructure/otel/collector.yaml`)

The collector has OTLP receivers on `0.0.0.0:4318` (HTTP) and `4317` (gRPC). Its processors are:

- `memory_limiter`, with a 256 MiB limit.
- `attributes/scrub`, which deletes `http.request.header.authorization`, `cookie`,
  `x-csrf-token` and `db.query.parameters`.
- `batch`.

The **only exporter is `debug`** (`verbosity: basic`), so traces go to the collector's log. To
keep them, add an exporter and reference it in `service.pipelines.traces.exporters`. Keep the
scrub processor in the pipeline. For example:

```yaml
exporters:
  debug: { verbosity: basic }
  otlphttp/tempo:
    endpoint: http://tempo:4318 # or your Jaeger/vendor OTLP endpoint
service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, attributes/scrub, batch]
      exporters: [otlphttp/tempo]
```

## 9. Durable events: the timeline you can always trust

Metrics and traces are sampled views. `execution_events` is the complete, gap-free,
per-execution record. Sequence numbers are allocated under the execution row lock in
`execTx.event` and in `appendEvent` in `execution-writer.ts`. Recovery actions leave explicit
markers:

- `recovery.lease_expired`, with payload `previousOwner` and `resolution`, from `recoverLeases`.
- `recovery.redispatched`, from `redispatch` in `orchestration/reconcile.go`.

Read the events through `GET /api/v1/workspaces/{workspaceId}/executions/{executionId}/events`,
or with SQL (see [troubleshooting](troubleshooting.md#read-only-sql-queries)).
