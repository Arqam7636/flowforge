# 08 — Observability for distributed failures

> In a system where every hop is asynchronous and retried, "the execution is stuck" can mean a
> dead worker, a lost message, a saturated workspace limit, a broken consumer group or a database
> outage. FlowForge gives each of these a distinct signal, and puts the most important one — the
> execution's own event log — in PostgreSQL, where it cannot be lost.

Operator guides: [observability](../operations/observability.md),
[troubleshooting](../operations/troubleshooting.md).

## The problem

A single execution touches the API, the outbox relay, two Redis streams, any orchestrator replica
and any worker. Logs are scattered across processes; a request-scoped trace ends when the API
returns `202`; and metrics aggregate away the one execution a user is asking about. Worse, the
system is _designed_ to self-heal, so the interesting failures are the ones that heal slowly or
not at all. The tooling must answer three questions: _what happened to this execution_, _which
component is unhealthy_, and _was anything recovered automatically_.

## Four signals, four jobs

| Signal                                | Scope         | Source of truth                                  | Answers                                                   |
| ------------------------------------- | ------------- | ------------------------------------------------ | --------------------------------------------------------- |
| Execution events (`execution_events`) | one execution | PostgreSQL, same transaction as the state change | what happened, in order, including recoveries             |
| Metrics (Prometheus)                  | fleet         | each process's `/metrics`                        | which component is unhealthy, is it getting worse         |
| Logs (slog JSON / pino)               | one process   | stdout                                           | why a specific operation failed                           |
| Traces (OTLP)                         | one hop       | spans linked through `traceparent`               | which process handled which message, and how long it took |

## Execution events: the timeline you can trust

Every engine transition appends to `execution_events` inside the transaction that made it
(`execTx.event` in [`engine.go`](../../services/engine/internal/orchestration/engine.go)), with a
gap-free per-execution `seq`. Events cannot describe something that was rolled back and cannot be
lost when Redis is. The SSE endpoint (`ExecutionStreamService` in
[`execution-stream.service.ts`](../../apps/api/src/executions/execution-stream.service.ts)) reads
only this table; Redis pub/sub on `ff:execution-events` is a wake-up with a 2 s polling fallback,
so a lost notification costs latency, never events.

Recovery actions are first-class events, so the timeline explains _why_ an attempt was repeated:

- `recovery.redispatched` — the reconciler re-sent a `node.dispatch` because the previous one was
  not consumed within `ENGINE_REDISPATCH_AFTER` (`Engine.redispatch`).
- `recovery.lease_expired` — a worker lost its lease; the payload records `previousOwner` (the
  worker's instance id) and `resolution` (the new node state):

```go
if err := t.event("recovery.lease_expired", nid, n.Attempt, map[string]any{"previousOwner": previousOwner, "resolution": newState}); err != nil {
    return err
}
if err := t.event(nodeEventForState(newState), nid, n.Attempt, map[string]any{"state": newState, "error": map[string]any{"code": code}}); err != nil {
    return err
}
```

Other events that matter for diagnosis: `node.retry_scheduled` (with `retryAt` and the error code),
`execution.stopping` (with the stop reason), `node.outcome_unknown`. The full list is in
[`execution-semantics.md` §9](../architecture/execution-semantics.md); payloads never contain node
outputs or secrets. The node endpoint (`/executions/{id}/nodes`) adds per-attempt rows from
`node_attempts`: status (`ABANDONED` marks a lost lease), `error_class`, `worker_id`, timestamps.

## Metrics: one per failure mode

Engine metrics are defined in [`metrics.go`](../../services/engine/internal/observability/metrics.go);
labels are bounded enums (status, node type, stream, outcome) — never execution or workspace ids.
The ones that map directly to failure modes:

| Failure mode                      | Metric                                                                                                                                | Alert                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Workers down or saturated         | `flowforge_oldest_ready_task_age_seconds`, `flowforge_ready_tasks`, `flowforge_worker_active_tasks / flowforge_worker_slots`          | `FlowForgeQueueAgeHigh` (> 120 s for 5 min)        |
| Workers crashing or stalling      | `flowforge_lease_recoveries_total{outcome}`, `flowforge_stale_results_discarded_total`                                                | `FlowForgeRepeatedWorkerRecovery` (> 10 in 15 min) |
| Relay down / Redis unavailable    | `flowforge_outbox_backlog`, `flowforge_outbox_oldest_unpublished_age_seconds`, `flowforge_outbox_publish_failures_total`              | `FlowForgeOutboxBacklogGrowing` (> 60 s for 5 min) |
| Messages lost and re-sent         | `flowforge_reconciler_actions_total{action="redispatch"}`                                                                             | —                                                  |
| Poison or over-delivered messages | `flowforge_dead_letters_total{stream,reason}`                                                                                         | `FlowForgeDeadLetters`                             |
| Backpressure from limits          | `flowforge_messages_handled_total{type="node.dispatch",outcome="backpressure"}`                                                       | —                                                  |
| Scheduler behind                  | `flowforge_scheduler_lag_seconds`                                                                                                     | `FlowForgeSchedulerLag` (> 120 s for 5 min)        |
| API failing                       | `flowforge_api_http_requests_total{status_class="5xx"}` ([`metrics.service.ts`](../../apps/api/src/observability/metrics.service.ts)) | `FlowForgeApiErrorRateHigh` (> 2 % for 10 min)     |
| Process not scrapeable            | `up`                                                                                                                                  | `FlowForgeDatabaseUnreachable`                     |

Gauges that describe durable state are computed _from PostgreSQL and Redis_, not from in-process
counters, by the orchestrator's stats loop every `ENGINE_STATS_INTERVAL` (15 s), so they are
correct even right after a restart (`Maintenance.RefreshStats` in
[`maintenance.go`](../../services/engine/internal/maintenance/maintenance.go)):

```go
if r, err := q.OldestReadyNodeAge(ctx); err == nil {
    m.metrics.OldestReadyTaskAge.Set(r.AgeSeconds)
    m.metrics.ReadyTasks.Set(float64(r.ReadyCount))
}
if r, err := q.OutboxStats(ctx); err == nil {
    m.metrics.OutboxBacklog.Set(float64(r.Backlog))
    m.metrics.OutboxOldestAge.Set(r.OldestAgeSeconds)
}
```

The alert rules live in [`alerts.yml`](../../infrastructure/prometheus/alerts.yml); each carries a
`runbook` annotation that points at a section of the troubleshooting guide:

```yaml
- alert: FlowForgeQueueAgeHigh
  expr: max(flowforge_oldest_ready_task_age_seconds) > 120
  for: 5m
  labels: { severity: page }
  annotations:
    summary: READY tasks have waited more than 2 minutes (workers saturated or down)
    runbook: docs/operations/troubleshooting.md#work-is-not-progressing
```

Six provisioned Grafana dashboards in
[`infrastructure/grafana/dashboards`](../../infrastructure/grafana/dashboards) group these:
API health, Execution engine health, Queue health, Worker throughput, Retry & recovery activity,
and Database & resources.

Caveats, all from reading the configuration rather than running it:
`flowforge_oldest_ready_task_age_seconds` is the age of the oldest `READY` node _including_ nodes
held back by a workflow's own `maxParallelNodes`, so a wide fan-out can raise it without any
worker problem; the orchestrator-computed gauges are exported by _every_ orchestrator replica, so
dashboard panels that `sum` them double-count with two replicas (alerts use `max`); the
`flowforge_api_auth_failures_total` counter is declared but never incremented; and no Alertmanager
is configured, so alerts are visible in Prometheus only. Details are in the
[observability guide](../operations/observability.md).

## Logs: correlation fields

Engine processes log JSON in production and demo (`LOG_FORMAT` default in
[`config.go`](../../services/engine/internal/config/config.go)) through `log/slog`. Every record
carries `service` and `instance_id`; worker records carry `worker_id`, and per-attempt records add
`execution_id`, `workspace_id`, `node_id` and `attempt` (`Worker.handle` builds that logger). The
relay, scheduler and maintenance add `component`. Stable messages worth alerting or searching on:
`stale_result_discarded`, `lease lost; cancelling handler`, `message dead-lettered`,
`reconciler action failed`, `claim failed; message left pending for redelivery`,
`outbox publish failed`, `read failed` / `orchestrator stream read failed`.

The API uses pino ([`logging.ts`](../../apps/api/src/observability/logging.ts)) with a minimal
request serializer (`id`, `method`, `path` without query string), the response `statusCode` and
`requestId`. The request id is a caller-supplied `X-Request-Id` if well-formed, otherwise a UUID
(`genReqId` in [`app.factory.ts`](../../apps/api/src/app.factory.ts)); it is echoed in the
`x-request-id` response header and in every RFC 9457 problem body as `requestId`
(`ProblemError.toBody` in [`problem.ts`](../../apps/api/src/common/problem.ts)). A user-reported
error therefore leads straight to the log line.

## Traces: links across asynchronous hops

The API's OpenTelemetry SDK ([`instrumentation.ts`](../../apps/api/src/instrumentation.ts), HTTP,
pg and ioredis instrumentations) is active only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. When a
request creates an execution, the active span's W3C `traceparent` is captured:

```ts
export function currentTraceparent(): string | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  const tp = carrier.traceparent;
  return tp && /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(tp) ? tp : undefined;
}
```

and stored in `executions.trace_parent` and in the `execution.start` outbox payload. In the
engine, `insertOutbox` adds `observability.TraceParent(traceCtx)` to every message it writes, and
each consumer starts its span with a **link** to the producer, not as a child:

```go
// LinkFrom builds span-start options linking to the producer of an asynchronous message.
// Asynchronous hops use links rather than parent/child so no span stays open for the lifetime
// of a workflow.
func LinkFrom(traceparent string) []trace.SpanStartOption {
    if traceparent == "" {
        return nil
    }
    ctx := propagator.Extract(context.Background(), propagation.MapCarrier{"traceparent": traceparent})
    sc := trace.SpanContextFromContext(ctx)
    if !sc.IsValid() {
        return nil
    }
    return []trace.SpanStartOption{trace.WithLinks(trace.Link{SpanContext: sc})}
}
```

`RunConsumer` names spans `orchestrator.<type>`, the worker `worker.node`, the relay
`outbox.publish`; spans carry `flowforge.execution_id`, `flowforge.node_execution_id`,
`flowforge.node_id`, `flowforge.node_type` and `flowforge.attempt` attributes. A parent/child
chain would keep one trace open for the lifetime of a 24-hour workflow and make a redelivered
message a second child of a finished span; links keep each hop a short trace that points back to
its cause.

What the code does _not_ do: the engine creates only those three span kinds (no pgx or Redis
instrumentation is imported); `outbox.publish` is not linked to the rows it publishes; outbox rows
written by the timer loop, the reconciler, the scheduler and the API's cancel path carry no
`traceparent`; and when no OTLP endpoint is configured the global tracer is the OpenTelemetry
no-op implementation, so no trace ids are generated and messages carry no `traceparent` (the
comment in `SetupTracing` suggests otherwise). Recovery is therefore best diagnosed from events
and metrics; traces show the happy path and its latency.

## Worked walkthrough: "my execution has been RUNNING for ten minutes"

1. **Timeline first.** `GET /workspaces/{ws}/executions/{id}/events`. Suppose it shows
   `node.ready` for `fetch` at 10:00:00, no `node.started`, and `recovery.redispatched` for `fetch`
   at 10:00:10, 10:00:20, … The engine believes the node is runnable and keeps re-sending it;
   nothing is claiming it. (Had the last event been `node.started` followed by
   `recovery.lease_expired` with `previousOwner: worker-…`, the problem would be a worker dying
   mid-attempt — go to step 4b.)
2. **Is it a limit?** Queue health dashboard: if
   `flowforge_messages_handled_total{type="node.dispatch",outcome="backpressure"}` rises, workers
   receive the message but refuse to claim because the workspace has
   `ENGINE_WORKSPACE_MAX_RUNNING_NODES` nodes running (`ClaimBackpressure` in
   [`worker_protocol.go`](../../services/engine/internal/orchestration/worker_protocol.go)). That is
   working as designed; the node starts when the workspace's other nodes finish.
3. **Are workers alive and reading?** Worker throughput dashboard: `Workers up`
   (`count(up{job="worker"} == 1)`) and utilisation. If workers are up but idle while
   `flowforge_ready_tasks` > 0 and `flowforge_oldest_ready_task_age_seconds` climbs
   (`FlowForgeQueueAgeHigh` will fire after five minutes above 120 s), check worker logs:
   - repeated `read failed` with a `NOGROUP` error means the `ff:tasks` stream or its group was
     deleted while the worker ran. The engine does not recreate groups at runtime
     (`EnsureGroup` runs at start-up only, see [06](06-reconciliation.md)); restarting the workers
     recreates the group and they consume the redispatched entries.
   - `claim failed; message left pending for redelivery` with database errors points at
     PostgreSQL (connection limits, `statement_timeout`).
4. **Correlate.** (a) Filter worker logs by `execution_id` to see claim and completion lines for
   this execution. (b) For a lease recovery, take `previousOwner` from the event: it is the
   worker's `ENGINE_INSTANCE_ID` (`<binary>-<host>-<random>`), whose host part is the container
   hostname. That worker's last log lines and restart count explain the crash, and the Retry &
   recovery dashboard shows whether it is isolated or systemic.
5. **Confirm in SQL** (read-only), using the same predicates as the reconciler:

   ```sql
   SELECT node_id, state, attempt, max_attempts, dispatched_at, lease_owner, lease_expires_at, next_attempt_at
   FROM node_executions WHERE execution_id = $1 ORDER BY node_id;
   ```

   `READY` with an old `dispatched_at` matches `StaleReadyExecutions`; `RUNNING` with a past
   `lease_expires_at` will be recovered on the next reconcile tick; `RETRY_WAIT` with a future
   `next_attempt_at` is simply waiting.

6. **Trace, if enabled.** The `worker.node` span for the eventual attempt links to the
   `orchestrator.execution.advance` span that dispatched it, which shows dispatch-to-claim latency.

Each step uses a signal that survives the failure it is diagnosing: events live in PostgreSQL,
gauges are recomputed from PostgreSQL and Redis, and the reconciler keeps writing evidence while
it repairs.

## Trade-offs

- **Events in the primary database** cost write volume (several rows per node) but give an
  ordered, transactional audit trail. Retention removes them with their execution after
  `ENGINE_RETENTION_DAYS`.
- **Bounded labels** keep Prometheus cardinality fixed; per-execution questions go to events and
  logs instead.
- **Span links** trade a single end-to-end waterfall for correctness under retries and long waits.

## How it is tested

- `TestServerEndpoints` and `TestLoggerAndTracePropagation` in
  [`observability_test.go`](../../services/engine/internal/observability/observability_test.go).
- Recovery events are asserted by integration and resilience tests: `recovery.lease_expired` in
  `TestStaleWorkerIsFencedOut`, `recovery.redispatched` in `TestRedisMessageLossRecovered`
  ([`reliability_test.go`](../../services/engine/internal/itest/reliability_test.go)) and in the
  `redis-message-loss` scenario ([`run.mjs`](../../tests/resilience/run.mjs)); `stale-worker-fenced`
  asserts the `stale_result_discarded` log line.
- Gap-free event logs: `assertEventLog` in
  [`harness_test.go`](../../services/engine/internal/itest/harness_test.go), used by several
  integration tests.
- SSE replay, resume after `Last-Event-ID`, and the reset event:
  [`executions.int.test.ts`](../../apps/api/test/integration/executions.int.test.ts) and
  [`03-live-updates.spec.ts`](../../tests/e2e/specs/03-live-updates.spec.ts).
- Log redaction: "never leaks the plaintext into responses, logs or audit records" in
  [`credentials.int.test.ts`](../../apps/api/test/integration/credentials.int.test.ts).
- The dashboards are generated by
  [`scripts/generate-grafana-dashboards.py`](../../scripts/generate-grafana-dashboards.py) from the
  metric definitions; neither the dashboards nor the alert rules are exercised by an automated test
  (no `promtool` check is configured in `.github/workflows`).
