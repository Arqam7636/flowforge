# Scaling

FlowForge scales by adding worker processes (node execution) and, to a lesser degree,
orchestrator replicas (state transitions). Both coordinate only through PostgreSQL and Redis
consumer groups, so replicas need no configuration to find each other. All of this runs on one
host in the reference deployment ([ADR-0014](../adr/0014-single-host-deployment-baseline.md)):
extra replicas add throughput and process-level fault tolerance, not host-level availability.

No capacity numbers are given here. Size from the signals below, measured on your own workload.

## Workers

```bash
# persistent: set WORKER_REPLICAS in .env.production (deploy.replicas: ${WORKER_REPLICAS:-2})
docker compose -f compose.production.yaml --env-file .env.production up -d --scale worker=6
```

How a worker uses capacity (`Worker.Run` in `services/engine/internal/execution/worker.go`):

- It holds a semaphore of `WORKER_CONCURRENCY` slots (default 16) and reads from `ff:tasks`
  with `XREADGROUP COUNT = <free slots>`. It never reads more messages than it can run, so
  messages stay in the stream (or pending) instead of queueing inside one process.
- Every `ENGINE_CLAIM_IDLE/2` it runs `XAUTOCLAIM` to take over entries left pending by crashed
  or backpressured consumers.
- Node handlers run outside database transactions. A slot occupies a DB connection only for
  short transactions (claim, lease renewal, input loading, fenced completion). That is why the
  default pool (`DATABASE_MAX_CONNS=10`) is smaller than the slot count (16).
- All replicas join the consumer group `workers`. Each needs a **distinct consumer name**, which
  is `ENGINE_INSTANCE_ID`, defaulting to `worker-<hostname>-<random>` (`defaultInstanceID` in
  `config.go`). Do not set `ENGINE_INSTANCE_ID` to a fixed value on a scaled service: replicas
  would share one consumer and one lease-owner identity.

Scale `WORKER_CONCURRENCY` (more slots per process) when nodes are I/O bound and the container's
CPU and memory have headroom. Scale replicas when a process is CPU- or memory-bound or you want
smaller failure units. Each replica has a 1 CPU / 512 MiB limit in `compose.production.yaml`.

Scaling down: `--scale worker=N` sends SIGTERM to the removed replicas. They drain for
`ENGINE_SHUTDOWN_GRACE`, and anything still running is recovered through lease expiry. Mind the
Docker stop-timeout gap described in [upgrades.md](upgrades.md#restart-order-and-graceful-shutdown).

## Orchestrators

`compose.production.yaml` runs `deploy.replicas: 2`. Every orchestrator runs every loop: relay,
stream consumer, timers, reconciler, scheduler, retention, stats (`cmd/orchestrator/main.go`).
That is safe because each loop partitions or serializes work in PostgreSQL:

| Loop                   | Multi-replica mechanism                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Every state transition | `SELECT … FROM executions … FOR UPDATE` first (`withExecution`, `engine.go`); one writer per execution at a time   |
| Timers, reconciler     | Candidate scans, then `LockExecutionSkipLocked` per execution: an execution locked by another replica is skipped   |
| Stream consumer        | Shared consumer group `orchestrator` on `ff:orchestrator`; duplicates are harmless because handlers are idempotent |
| Outbox relay           | `ClaimOutboxBatch`: `FOR UPDATE SKIP LOCKED` + `claimed_until` lease per row                                       |
| Execution start        | `pg_advisory_xact_lock(globalStartLockKey)` in `start()` (`advance.go`) serializes all starts                      |
| Scheduler              | `ClaimDueSchedules … FOR UPDATE SKIP LOCKED`; `scheduled_occurrences` unique on `(schedule_id, fire_at)`           |
| Retention              | Bounded `DELETE … LIMIT` batches; concurrent replicas just delete different or no rows                             |

Reasons to add a third replica are limited. Most orchestrator work is short transactions, and
`ENGINE_ORCHESTRATOR_CONCURRENCY` (default 8) already bounds parallel message handling per
process. The **global start lock is a deliberate throughput ceiling**: every execution start
takes the same advisory lock, so start throughput does not grow with replicas
(`docs/verification/engine-notes.md`, "Known limitations").

## Distributed limits and where they are enforced

| Limit                                                                                                     | Enforced in                                                                                                         | Behaviour when reached                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Running executions per workspace (`workspaces.max_concurrent_executions`, default 20)                     | `start()`: `LockWorkspaceLimits` (`SELECT … FOR UPDATE` on the workspace row) + `CountRunningExecutionsInWorkspace` | Stays `QUEUED`; the reconciler retries `start` for QUEUED rows older than `ENGINE_REDISPATCH_AFTER`; `TIMED_OUT` after the queue-wait limit                            |
| Running executions globally (`ENGINE_GLOBAL_MAX_RUNNING_EXECUTIONS`, 500)                                 | `start()`: global advisory lock + `CountRunningExecutionsGlobal`                                                    | Same as above                                                                                                                                                          |
| Parallel nodes per execution (`settings.maxParallelNodes` ≤ `ENGINE_MAX_PARALLEL_NODES_PER_EXECUTION`, 8) | `advance()` dispatch loop counts `RUNNING` + dispatched `READY`                                                     | Extra nodes stay `READY` with `dispatched_at IS NULL` until a slot frees up                                                                                            |
| Running nodes per workspace (`ENGINE_WORKSPACE_MAX_RUNNING_NODES`, 50)                                    | `ClaimNode` (`worker_protocol.go`): `CountRunningNodesInWorkspace` inside the claim transaction                     | `ClaimBackpressure`: message not acked, re-claimed by `XAUTOCLAIM` after `ENGINE_CLAIM_IDLE` (60 s); metric `flowforge_messages_handled_total{outcome="backpressure"}` |
| Worker slots (`WORKER_CONCURRENCY`, 16)                                                                   | `Worker.Run` semaphore                                                                                              | Messages wait in the stream                                                                                                                                            |
| Email attempts per workspace (`ENGINE_EMAIL_RATE_LIMIT_PER_HOUR`, 100)                                    | `Email.Execute` via `CountRecentEmailAttempts`                                                                      | Retryable `rate-limited` failure with `Retry-After` 1 min                                                                                                              |
| Execution creation rate (`RATE_LIMIT_EXECUTIONS_PER_MINUTE`, 120/workspace)                               | API `ExecutionsService.assertCreationAllowed` (Redis-backed `RateLimiterService`)                                   | 429 `rate-limited`                                                                                                                                                     |
| Demo hourly quota (`DEMO_MAX_EXECUTIONS_PER_HOUR`)                                                        | same, demo only                                                                                                     | 429 `quota-exceeded`                                                                                                                                                   |

Because the per-workspace node limit is enforced at claim time, adding workers does not let one
workspace exceed 50 running nodes. Beyond that point, extra workers serve other workspaces. A
workspace sitting at its limit sees added latency (pending messages wait up to
`ENGINE_CLAIM_IDLE`), not errors.

## Capacity signals

Metric names are defined in `services/engine/internal/observability/metrics.go` and
`apps/api/src/observability/metrics.service.ts`. Dashboards are listed in
[observability.md](observability.md).

| Signal                                                                                                                   | Meaning / what to do                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sum(flowforge_worker_active_tasks) / sum(flowforge_worker_slots)`                                                       | Worker utilisation (Worker throughput dashboard). Sustained values near 1 mean all slots are busy: add slots or replicas.                                                                                                                                                                                                                                                                       |
| `flowforge_ready_tasks`, `flowforge_oldest_ready_task_age_seconds`                                                       | Durable READY backlog and its age, computed from PostgreSQL by the orchestrator (`RefreshStats`). **Caveat:** these count every `READY` node, including nodes held back by per-execution `maxParallelNodes` (not yet dispatched). A wide fan-out raises the age without any worker shortage. Check utilisation before adding workers. Alert `FlowForgeQueueAgeHigh` fires at > 120 s for 5 min. |
| `flowforge_queue_pending_messages{stream="ff:tasks"}`, `flowforge_queue_length`                                          | Delivered-but-unacked entries and stream length. Pending ≈ in-flight attempts plus backpressured or abandoned entries.                                                                                                                                                                                                                                                                          |
| `flowforge_messages_handled_total{outcome="backpressure"}`                                                               | Workspaces hitting `ENGINE_WORKSPACE_MAX_RUNNING_NODES`. Raise the limit or accept the latency; more workers will not help.                                                                                                                                                                                                                                                                     |
| `flowforge_executions_active{status="QUEUED"}`                                                                           | Executions waiting for a start slot: workspace or global limit reached, or the orchestrator is unable to start them.                                                                                                                                                                                                                                                                            |
| `flowforge_outbox_backlog`, `flowforge_outbox_oldest_unpublished_age_seconds`                                            | Relay throughput / Redis health. Growth with healthy Redis points to an orchestrator shortage or a slow DB.                                                                                                                                                                                                                                                                                     |
| `flowforge_db_pool_acquired_connections` vs `flowforge_db_pool_max_connections`, `flowforge_db_pool_empty_acquire_total` | Engine pool saturation per process. A rising empty-acquire count means callers waited for a connection: raise `DATABASE_MAX_CONNS` within the budget below.                                                                                                                                                                                                                                     |
| `flowforge_api_db_pool_connections{state="waiting"}`                                                                     | API pool saturation.                                                                                                                                                                                                                                                                                                                                                                            |
| `process_cpu_seconds_total`, `process_resident_memory_bytes` (engine); `flowforge_api_process_*` (API)                   | Container headroom against the compose limits. API default metrics carry the `flowforge_api_` prefix (`collectDefaultMetrics({prefix})`), so the Resources dashboard's unprefixed panels show engine jobs only.                                                                                                                                                                                 |

**Gauges with several orchestrators.** Every orchestrator replica runs `RefreshStats` and
publishes the same database-derived gauges: `flowforge_executions_active`,
`flowforge_ready_tasks`, `flowforge_oldest_ready_task_age_seconds`, `flowforge_outbox_*`,
`flowforge_queue_*`, `flowforge_scheduler_lag_seconds`. Queries using `max(...)` (the alerts
and most panels) are correct. The Execution engine health panel
`sum by (status) (flowforge_executions_active)` counts each execution once per orchestrator, so
with the default 2 replicas it shows twice the real number.

## PostgreSQL connection budget

The arithmetic below uses the code defaults. It is not a measurement.

| Process           | Pool                                           | Extra connections                                                                 |
| ----------------- | ---------------------------------------------- | --------------------------------------------------------------------------------- |
| API (×1)          | `DATABASE_POOL_MAX` = 20 (`DatabaseService`)   | –                                                                                 |
| orchestrator (×O) | `DATABASE_MAX_CONNS` = 10 (`persistence.Open`) | +1 dedicated `LISTEN flowforge_outbox` connection (`Relay.listen`, `pgx.Connect`) |
| worker (×W)       | `DATABASE_MAX_CONNS` = 10                      | –                                                                                 |
| migrate           | short-lived, one-shot                          | –                                                                                 |

```
peak connections ≈ 20·A + 11·O + 10·W
defaults (A=1, O=2, W=2):  20 + 22 + 20 = 62
```

`compose.production.yaml` starts PostgreSQL with `max_connections=200`. PostgreSQL also keeps
`superuser_reserved_connections` (3 by default) for administrators. With A=1 and O=2,
workers fit while `20 + 22 + 10·W ≤ 197`, i.e. **W ≤ 15** at the default pool size. Pools open
connections lazily, so these are upper bounds. Beyond that point, lower `DATABASE_MAX_CONNS`
for workers (passed through an override; see [configuration.md](configuration.md)), raise
`max_connections` together with PostgreSQL memory, or put PgBouncer in transaction mode in
front of the database. Session-level features are used in two places: the relay's
`LISTEN` connection and the goose advisory lock in `migrate`. Both need a direct (session)
connection, not a transaction-pooled one. Managed databases often have lower connection
limits; redo the arithmetic with theirs.

## Redis

The bundled Redis runs with `--maxmemory 512mb --maxmemory-policy noeviction`. Streams are
added without `MAXLEN`. They are trimmed by the orchestrator's stats loop (`TrimAcked` in
`queue/streams.go`, every `ENGINE_STATS_INTERVAL`) only below the oldest pending entry, the
group's last-delivered id and `now − ENGINE_STREAM_RETENTION` (24 h). Memory therefore grows
with message rate × retention window plus any pending backlog.

If memory is exhausted, `noeviction` makes `XADD` fail. The relay then marks the batch failed
and retries it after a fixed 1 s delay (`available_at = now + 1s` via `MarkOutboxFailed`, `relay.go`), so nothing is lost. The
unpublished outbox grows instead, which is what `FlowForgeOutboxBacklogGrowing` detects. Lower
`ENGINE_STREAM_RETENTION` or raise `maxmemory` together with the container's 768 MiB limit.
Keep `noeviction`; see [deployment.md](deployment.md#external-managed-postgresql-and-redis).

## Checklist

1. Check worker utilisation and READY age (excluding wide fan-outs) → add `WORKER_REPLICAS` or
   `WORKER_CONCURRENCY`.
2. Check backpressure and QUEUED counts → these are limits, not capacity. Adjust the limits if
   the business case allows it.
3. Recompute the PostgreSQL connection budget before every scale-up.
4. Watch Redis memory and the outbox age after raising throughput.
