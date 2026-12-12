# Troubleshooting

This page contains runbooks for FlowForge incidents. The headings `API errors`, `Work is not progressing`,
`Workers crashing`, `Redis outage`, `Scheduler lag`, `Database outage` and `Dead letters` are the
targets of the `runbook` annotations in `infrastructure/prometheus/alerts.yml`. Do not rename
them.

Two rules hold during every incident:

1. **PostgreSQL is the source of truth.** Redis holds wake-ups and messages only. The reconciler
   rebuilds lost messages from database state (`Engine.Reconcile`,
   `services/engine/internal/orchestration/reconcile.go`). Most incidents resolve once the failed
   dependency returns, and the fix is usually "restore the dependency, then watch".
2. **Do not hand-edit execution state.** The `executions_transition_guard` and
   `node_executions_transition_guard` triggers (`database/migrations/00003_execution_engine.sql`)
   reject illegal transitions, rewrites of terminal rows and fencing-token decreases. A manual
   `UPDATE` that the triggers accept can still break invariants the engine relies on: the
   locking order, the gap-free `event_seq`, and outbox pairing. Use the API (cancel, re-run)
   instead.

Commands below use the production file. For the development stack, drop
`-f compose.production.yaml --env-file .env.production`.

```bash
DC="docker compose -f compose.production.yaml --env-file .env.production"
$DC ps
$DC logs --since 30m orchestrator worker api
$DC exec postgres psql -U flowforge -d flowforge   # then: BEGIN READ ONLY;
$DC exec redis sh -c 'redis-cli -a "$REDIS_PASSWORD" --no-auth-warning'
```

All SQL on this page is `SELECT`-only. Run it inside `BEGIN READ ONLY; … ROLLBACK;` so a typo
cannot write. Metric and log names are explained in [observability.md](observability.md).

---

## API errors

**Alert:** `FlowForgeApiErrorRateHigh`. The 5xx ratio of
`flowforge_api_http_requests_total` has been above 2 % for 10 minutes.

**Diagnose**

1. Open dashboard `ff-api` ("FlowForge / API health") and use the "Slowest routes" and request-rate
   panels to find which routes fail.
2. Ask a user for the `requestId` from the error body. Every RFC 9457 response carries it
   (`ProblemError.toBody`, `apps/api/src/common/problem.ts`). It also appears in the
   `x-request-id` response header. Search the API logs for it. 5xx errors are logged once as
   `unhandled error` by `ProblemFilter` (`apps/api/src/common/problem.filter.ts`). The response
   body deliberately says only "An unexpected error occurred."
3. Check readiness: `$DC exec api node -e "fetch('http://127.0.0.1:3000/readyz').then(r=>r.text()).then(console.log)"`.
   The response reports `checks.database` and `checks.redis` (`app.factory.ts`).
4. Check pool exhaustion on the `ff-resources` dashboard: `flowforge_api_db_pool_connections{state="waiting"}`
   above 0 for a long time means `DATABASE_POOL_MAX` (default 20) is too small, or queries are
   slow. Look at the PostgreSQL log. The production compose file sets `log_min_duration_statement=1000`.

**Act**

- If `database` is unavailable, follow [Database outage](#database-outage).
- If only Redis is down, the API keeps working. Execution creation writes PostgreSQL only. The
  execution rate limiter and the global Fastify limiter fail open (`RateLimiterService`,
  `skipOnError: true` in `app.factory.ts`). SSE falls back to its 2 s poll
  (`ExecutionStreamService`). 5xx errors are therefore not expected from a Redis outage alone.
- If 5xx errors come from one route, roll back the last deploy ([upgrades.md](upgrades.md)).

**Do not:** raise rate limits to silence 429s. Those are 4xx and are not part of this alert.

---

## Work is not progressing

**Alert:** `FlowForgeQueueAgeHigh`. `max(flowforge_oldest_ready_task_age_seconds) > 120` for
5 minutes.

The gauge includes `READY` nodes that are deliberately held back by `maxParallelNodes`
(`dispatched_at IS NULL`, see `advance()` in `orchestration/advance.go`). Rule that out first.

**Diagnose**

1. Are workers up and busy? On the `ff-workers` dashboard, check utilisation
   `sum(flowforge_worker_active_tasks) / sum(flowforge_worker_slots)` and `count(up{job="worker"} == 1)`.
   - About 100 % utilisation means you are saturated. Scale out ([scaling.md](scaling.md)).
   - About 0 % utilisation with a READY backlog means workers are not receiving messages.
2. Classify the READY nodes:

   ```sql
   SELECT execution_id, node_id, ready_at, dispatched_at,
          statement_timestamp() - ready_at AS waiting
   FROM node_executions WHERE state = 'READY' ORDER BY ready_at LIMIT 50;
   ```

   | Pattern                                                                                                     | Meaning                                                                                                                                                                                                                |
   | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `dispatched_at IS NULL`                                                                                     | The orchestrator is holding the node because of the per-execution parallelism limit. This is expected.                                                                                                                 |
   | `dispatched_at` older than `ENGINE_REDISPATCH_AFTER` (10 s) and repeatedly bumped                           | Messages are being re-sent but not consumed. Look for `recovery.redispatched` events.                                                                                                                                  |
   | `dispatched_at` set and the worker metric `flowforge_messages_handled_total{outcome="backpressure"}` rising | The `ENGINE_WORKSPACE_MAX_RUNNING_NODES` limit (default 50) has been reached for that workspace. The message stays pending until `XAUTOCLAIM` after `ENGINE_CLAIM_IDLE` (60 s) (`Worker.handle`, `ClaimBackpressure`). |

3. Check the stream: `XINFO GROUPS ff:tasks` and `XPENDING ff:tasks workers`. A missing group
   means you are in the NOGROUP situation; see [Redis outage](#redis-outage).
4. Check worker logs for `read failed`, `claim failed; message left pending for redelivery`, or
   `recording node result failed`.

**Act:** scale workers if they are saturated. Restart workers if their logs show `NOGROUP`. Raise
`ENGINE_WORKSPACE_MAX_RUNNING_NODES` only if one tenant is legitimately large.

**Do not:** `XADD` messages by hand. The reconciler re-sends dispatches from state, and duplicates
are discarded by the claim's `state='READY'` guard.

---

## Workers crashing

**Alert:** `FlowForgeRepeatedWorkerRecovery`. More than 10 lease recoveries
(`flowforge_lease_recoveries_total`) in 15 minutes.

A lease recovery means a `RUNNING` node's `lease_expires_at` passed without renewal
(`recoverLeases`). Its `outcome` label is the resulting state:

| Outcome           | When                                                |
| ----------------- | --------------------------------------------------- |
| `RETRY_WAIT`      | The operation is idempotent and attempts remain.    |
| `FAILED`          | The operation is idempotent and no attempts remain. |
| `OUTCOME_UNKNOWN` | The operation is non-idempotent.                    |
| `CANCELLED`       | The execution was stopping.                         |

**Diagnose**

1. Check restart counts with `$DC ps` and `docker inspect --format '{{.RestartCount}}' <container>`.
   Look for OOM kills. Workers are limited to 1 CPU and 512 MiB in `compose.production.yaml`.
2. Search the worker logs for `node handler panicked` (a recovered panic, recorded as `internal-error`),
   `lease renewal failed` (database trouble), and `lease lost; cancelling handler`.
3. Find which attempts were abandoned:

   ```sql
   SELECT a.execution_id, a.node_id, a.attempt, a.worker_id, a.started_at, a.finished_at, a.error->>'code' AS code
   FROM node_attempts a WHERE a.status = 'ABANDONED' AND a.started_at > now() - interval '1 hour'
   ORDER BY a.started_at DESC LIMIT 50;
   ```

   If the same `worker_id` (= `ENGINE_INSTANCE_ID`) appears repeatedly, that worker is the problem.

4. `flowforge_stale_results_discarded_total` rising means workers are alive but **stalling** past
   the lease: CPU starvation, long GC pauses, or a database outage blocking heartbeats. In that
   case the worker logs `stale_result_discarded`.

**Act**

- Fix memory or CPU limits, or reduce `WORKER_CONCURRENCY`.
- Check whether OUTCOME_UNKNOWN nodes resulted; see [OUTCOME_UNKNOWN](#outcome_unknown-nodes).
- Graceful shutdown drains for `ENGINE_SHUTDOWN_GRACE` (default 25 s, `Worker.Run`).
  `compose.production.yaml` sets no `stop_grace_period`, and Docker's default stop timeout
  (10 s) is shorter than that. Restarts can therefore SIGKILL attempts that would have finished,
  which converts them into lease recoveries. Set `stop_grace_period: 30s` on `worker` in an
  override if this matters.

---

## Redis outage

**Alert:** `FlowForgeOutboxBacklogGrowing`. `max(flowforge_outbox_oldest_unpublished_age_seconds) > 60`
for 5 minutes. It usually means the relay cannot `XADD`.

**What happens during the outage** (from the code):

- **API:** keeps accepting runs, cancels and webhooks. They are durable rows plus outbox rows
  (`insertQueuedExecution`). `/readyz` reports `redis: unavailable`.
- **Relay:** `PublishBatch` fails. Rows get `last_error='redis publish failed'` and
  `available_at = now()+1s` (`MarkOutboxFailed`), and `flowforge_outbox_publish_failures_total`
  increases. `PublishBatch` does not return an error in this case, so `Relay.Run` keeps its
  normal poll interval (its exponential backoff, capped at 5 s, applies only to PostgreSQL claim
  or mark failures); the rows are retried about once per second.
- **Workers:** stop receiving. In-flight attempts continue, because heartbeats and completions
  use PostgreSQL only. Their `execution.advance` rows queue in the outbox.
- **After Redis returns:** the relay drains the backlog. The `redis-outage` resilience scenario
  (`tests/resilience/run.mjs`) stops Redis for 10 s and asserts that all 5 executions succeed.

**Diagnose:**

```sql
SELECT count(*) AS backlog, min(created_at) AS oldest, max(publish_attempts) AS max_attempts,
       count(*) FILTER (WHERE last_error = 'invalid topic or payload') AS parked
FROM outbox_events WHERE published_at IS NULL;
```

If `parked` is greater than 0, those rows were rejected by the relay as malformed and deferred by
86 400 s (`relay.go`). That is a bug, not an outage; report it.

**If Redis lost its data** (no AOF, a new volume, `FLUSHALL`), the consumer groups disappear with
the streams. The relay's next `XADD` recreates the stream **without** a group. There is **no
`NOGROUP` handling** in the engine:

- `EnsureGroup` (`internal/queue/streams.go`) runs only at process start (`Worker.Run`,
  `Engine.RunConsumer`).
- Running workers and orchestrators then log `read failed` / `autoclaim failed` /
  `orchestrator stream read failed`, with `NOGROUP` errors, every second.
- PostgreSQL state is unaffected. The reconciler still advances executions directly through its
  stalled/unpropagated scan (`advanceExecution` with `touch=true` in `Reconcile`), so
  orchestrator-side progress continues slowly.
- Node dispatch does **not** recover until a worker restarts and recreates the `workers` group.
  `EnsureGroup` creates groups from ID `0`, so the re-sent entries are delivered.

This analysis comes from reading the code. The tested scenarios restart the worker after deleting
streams: `redis-message-loss` runs `DEL ff:tasks` with the worker stopped, and
`TestRedisMessageLossRecovered` starts its worker after `FLUSHALL`.

```text
XINFO GROUPS ff:tasks            # expect one group "workers"; [] or "no such key" ⇒ restart workers
XINFO GROUPS ff:orchestrator     # expect "orchestrator"
XLEN ff:tasks
XPENDING ff:tasks workers        # summary: count, min/max id, per-consumer counts
XPENDING ff:tasks workers - + 10 # oldest pending entries with idle time and delivery count
XINFO CONSUMERS ff:tasks workers
```

**Act:** restore Redis. If its data was lost, run `$DC restart worker orchestrator`. Nothing has to
be restored into Redis; `scripts/restore.sh` itself runs `FLUSHDB` before restarting the stack.

**Do not:** run `FLUSHALL` on a live system as a fix, or delete outbox rows.

---

## Scheduler lag

**Alert:** `FlowForgeSchedulerLag`. `max(flowforge_scheduler_lag_seconds) > 120` for 5 minutes.
The gauge is `now − min(next_fire_at)` over enabled, due schedules (`SchedulerLag` query). The
scheduler also sets it per fire in `fireOne`.

**Diagnose**

1. Is an orchestrator running? The scheduler is a loop inside every orchestrator, ticking every
   `ENGINE_SCHEDULER_INTERVAL` (1 s) (`cmd/orchestrator/main.go`). Look for `periodic task failed`
   with `task=scheduler`.
2. Inspect the schedules:

   ```sql
   SELECT id, workflow_id, cron_expression, timezone, missed_run_policy, enabled, config_version,
          next_fire_at, last_fire_at, last_error, statement_timestamp() - next_fire_at AS lag
   FROM workflow_schedules WHERE enabled ORDER BY next_fire_at NULLS FIRST LIMIT 50;
   ```

   - `next_fire_at IS NULL` with `last_error` set: the plan failed, and the schedule is not retried
     until the API changes it (`ListUnplannedSchedules`).
   - A large `lag` on many rows: the scheduler is not running or its transaction fails.
     `fire` claims a batch of 100 due rows in **one** transaction; one failing `fireOne` rolls back
     the whole batch.

3. Look at the recent occurrences of a schedule:

   ```sql
   SELECT fire_at, outcome, execution_id, created_at FROM scheduled_occurrences
   WHERE schedule_id = '<id>' ORDER BY fire_at DESC LIMIT 20;
   ```

   `skipped_no_version` means the workflow has no active published version. `skipped_missed`
   means the lateness exceeded `ENGINE_SCHEDULE_GRACE` (1 m) under the `skip` policy.

**Act:** restore the orchestrator or database. After downtime longer than the grace period, at
most one execution per schedule runs (`catch_up_one`) or none (`skip`). There is no burst.

---

## Database outage

**Alert:** `FlowForgeDatabaseUnreachable`. `up{job=~"api|orchestrator|worker"} == 0` or no
healthy orchestrator target, for 2 minutes. The engine keeps serving `/metrics` while PostgreSQL is
down, so a pure database outage may **not** fire this alert. Check `/readyz` and the logs.

**What happens**

- **API:** request handlers return 5xx, and `/readyz` returns 503 with `database: unavailable`.
- **Engine loops:** log `periodic task failed`, `message handling failed; left pending for redelivery`
  (orchestrator) and `claim failed` (worker). Messages are not acknowledged, so they are
  redelivered or reclaimed later.
- **Heartbeats:** fail (`lease renewal failed`). Leases are measured with the database clock
  (`statement_timestamp()`), so after recovery the reconciler may expire them. A handler that
  finished during the outage retries its completion 5 times with 0.5–2.5 s back-off
  (`Worker.execute`), then gives up without acking; lease recovery resolves the node.
- **Process start:** a process that starts while PostgreSQL is down retries for 60 s
  (`app.ConnectDB`), exits, and is restarted by `restart: unless-stopped`.

The `postgres-outage` resilience scenario stops PostgreSQL for 8 s mid-run and asserts that all
3 executions succeed.

**Act:** restore PostgreSQL (managed service status, disk space, `max_connections`, which is 200 in
the compose files). Then run `$DC up -d --wait` and watch `ff-retries` for lease recoveries and
OUTCOME_UNKNOWN nodes. If data was lost, see [backup-restore.md](backup-restore.md).

---

## Dead letters

**Alert:** `FlowForgeDeadLetters`. Any increase of `flowforge_dead_letters_total` in the last hour.

| `reason`                   | Producer              | Meaning                                                                                                                            |
| -------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `invalid-message`          | worker / orchestrator | JSON or schema validation failed. On the orchestrator stream, a `node.dispatch` message also counts.                               |
| `wrong-message-type`       | worker                | A valid message that is not `node.dispatch`.                                                                                       |
| `delivery-budget-exceeded` | worker / orchestrator | Delivered more than `ENGINE_MAX_DELIVERIES` (10) times. This usually follows repeated claim/handling errors, or long backpressure. |

```sql
SELECT id, stream, consumer_group, message_id, reason, delivery_count, created_at, left(raw_payload, 300) AS payload
FROM queue_dead_letters ORDER BY id DESC LIMIT 50;
```

Dead-lettering acknowledges the stream entry but does not touch execution state. If the work is
still pending, the reconciler re-creates it from state: READY nodes are redispatched, and stalled
executions are re-advanced. Check the execution named in the payload with the queries below. If it
progressed, no action is needed.

Repeated `invalid-message` entries mean something other than the relay is writing to the streams,
or there is a contract mismatch (`packages/workflow-schema/schema/queue-message.v1.schema.json`).
Treat that as a security signal. Rows are retained for `ENGINE_DEAD_LETTER_RETENTION_DAYS` (30).

---

## Stuck executions

Start with the execution's timeline, then its nodes:

```sql
SELECT id, workspace_id, status, stop_reason, error, created_at, queue_expires_at, started_at,
       deadline_at, last_progress_at, statement_timestamp() AS db_now
FROM executions WHERE id = '<execution-id>';

SELECT node_id, node_type, state, attempt, max_attempts, ready_at, dispatched_at, next_attempt_at,
       lease_owner, lease_expires_at, fencing_token, propagated_at, error->>'code' AS code
FROM node_executions WHERE execution_id = '<execution-id>' ORDER BY node_id;

SELECT seq, created_at, type, node_id, attempt, payload
FROM execution_events WHERE execution_id = '<execution-id>' ORDER BY seq;
```

The API offers the same data at `GET /api/v1/workspaces/{ws}/executions/{id}`, `…/nodes` and `…/events`
(`packages/contracts/src/routes.ts`).

| Status / symptom                                              | Likely cause                                                                                                                                                                                                  | What resolves it                                                                                                                                                                                                                                  |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `QUEUED` for a long time                                      | A workspace `max_concurrent_executions` limit (default 20; 2 for demo guests) or `ENGINE_GLOBAL_MAX_RUNNING_EXECUTIONS` (500) has been reached, so `start` leaves it `QUEUED`. Or no orchestrator is running. | The reconciler retries `start` for QUEUED executions older than `ENGINE_REDISPATCH_AFTER`, oldest first, 100 per pass. After `queue_expires_at` (`EXECUTION_MAX_QUEUE_WAIT_SECONDS`, 1 h) the execution becomes `TIMED_OUT` with `queue-timeout`. |
| `RUNNING`, nodes `READY`                                      | See [Work is not progressing](#work-is-not-progressing).                                                                                                                                                      | Redispatch every `ENGINE_REDISPATCH_AFTER`.                                                                                                                                                                                                       |
| `RUNNING`, node `RUNNING` with `lease_expires_at` in the past | The worker died or stalled.                                                                                                                                                                                   | `recoverLeases` on the next reconcile pass (5 s). If it persists, no orchestrator is running.                                                                                                                                                     |
| `RUNNING`, node `RETRY_WAIT`/`WAITING`                        | A durable timer.                                                                                                                                                                                              | The timer loop moves the node when `next_attempt_at <= now()` (500 ms poll).                                                                                                                                                                      |
| `RUNNING` with `stop_reason` set, or `CANCELLING`             | Waiting for `RUNNING` nodes to resolve.                                                                                                                                                                       | The worker learns of the stop via the `ff:cancel` poke or its next heartbeat (≤ `ENGINE_HEARTBEAT_INTERVAL`, 10 s), or via lease expiry (≤ `ENGINE_LEASE_DURATION` 30 s plus a reconcile pass).                                                   |
| Terminal node with `propagated_at IS NULL`                    | An `execution.advance` was lost.                                                                                                                                                                              | The reconciler re-advances after 2 s (`UnpropagatedExecutions`), or after `ENGINE_STALL_AFTER` (30 s) without progress.                                                                                                                           |

To stop an execution, use `POST /api/v1/workspaces/{ws}/executions/{id}/cancel`. It returns `409
execution-already-stopping` if a different stop reason already won.

---

## OUTCOME_UNKNOWN nodes

`OUTCOME_UNKNOWN` means a non-idempotent operation may or may not have happened, and FlowForge
will not repeat it. Two paths lead here:

- **Ambiguous failure:** the HTTP request was written but no response arrived, or the SMTP
  session failed after `DATA` (`classifyTransportError` in `nodes/http.go`, `Email.Execute`).
- **Lease expiry:** the worker lost its lease during an email or a POST/PATCH without
  `idempotent: true` (`leaseRecoveryOutcome`).

The execution fails with `error.code = node-failed`.

```sql
SELECT e.workspace_id, n.execution_id, n.node_id, n.node_type, n.id AS node_execution_id,
       n.finished_at, n.error->>'code' AS code, n.error->>'message' AS message
FROM node_executions n JOIN executions e ON e.id = n.execution_id
WHERE n.state = 'OUTCOME_UNKNOWN' ORDER BY n.finished_at DESC LIMIT 50;
```

**Procedure.** v1 has no "mark resolved" operation (see the known limitations in
`docs/verification/engine-notes.md`).

1. Verify the external system:
   - **HTTP node with `sendIdempotencyKey: true`:** the request carried
     `Idempotency-Key: <node_execution_id>`, which is stable across attempts (`HTTPRequest.Execute`).
     Search for that key at the receiver.
   - **Email:** the message carried `Message-ID: <node_execution_id.attempt@flowforge>`.
2. If the effect did **not** happen, re-run with `POST /api/v1/workspaces/{ws}/executions/{id}/rerun`
   (permission `executions.run`). This creates a **new** execution of the same version with the
   same `trigger_input` (`ExecutionsService.rerun`). It replays **every** node, including side
   effects that already succeeded upstream. If that is unacceptable, run a purpose-built workflow
   instead.
3. If the effect did happen, record that outside FlowForge. The execution stays `FAILED`.

---

## Read-only SQL queries

```sql
BEGIN READ ONLY;

-- Active executions by status (what flowforge_executions_active reports)
SELECT status, count(*) FROM executions WHERE status IN ('QUEUED','RUNNING','CANCELLING') GROUP BY status;

-- Least recently progressing active executions
SELECT id, workspace_id, status, stop_reason, last_progress_at, statement_timestamp() - last_progress_at AS idle
FROM executions WHERE status IN ('QUEUED','RUNNING','CANCELLING') ORDER BY last_progress_at LIMIT 20;

-- Workspaces at their execution limit
SELECT w.id, w.slug, w.max_concurrent_executions,
       count(*) FILTER (WHERE e.status IN ('RUNNING','CANCELLING')) AS running,
       count(*) FILTER (WHERE e.status = 'QUEUED') AS queued
FROM workspaces w JOIN executions e ON e.workspace_id = w.id AND e.status IN ('QUEUED','RUNNING','CANCELLING')
GROUP BY w.id ORDER BY queued DESC LIMIT 20;

-- Running nodes per workspace (vs ENGINE_WORKSPACE_MAX_RUNNING_NODES)
SELECT workspace_id, count(*) FROM node_executions WHERE state = 'RUNNING' GROUP BY 1 ORDER BY 2 DESC LIMIT 20;

-- Expired leases awaiting recovery
SELECT execution_id, node_id, lease_owner, fencing_token, statement_timestamp() - lease_expires_at AS overdue
FROM node_executions WHERE state = 'RUNNING' AND lease_expires_at < statement_timestamp();

-- Due timers that have not been picked up
SELECT execution_id, node_id, state, next_attempt_at FROM node_executions
WHERE state IN ('RETRY_WAIT','WAITING') AND next_attempt_at <= statement_timestamp() LIMIT 50;

-- Attempts of one node (attempt history with fencing tokens)
SELECT attempt, fencing_token, worker_id, status, error_class, error->>'code' AS code, started_at, finished_at
FROM node_attempts WHERE execution_id = '<execution-id>' AND node_id = '<node-id>' ORDER BY attempt;

-- Recovery activity in the last hour
SELECT type, count(*) FROM execution_events
WHERE type LIKE 'recovery.%' AND created_at > now() - interval '1 hour' GROUP BY type;

-- Unpublished outbox rows
SELECT id, topic, execution_id, created_at, available_at, claimed_by, claimed_until, publish_attempts, last_error
FROM outbox_events WHERE published_at IS NULL ORDER BY id LIMIT 50;

ROLLBACK;
```

Every column above exists in `database/migrations/` (00001–00003). `statement_timestamp()` is the
same clock the engine uses for leases and timers.
