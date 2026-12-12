# 02 — Durable retries, delays and deadlines

> A retry scheduled for 10:00:30 must happen at 10:00:30 even if every FlowForge process was
> restarted at 10:00:10. FlowForge never keeps a timer in memory; it keeps a timestamp in a row.

Normative spec: [`execution-semantics.md` §7.3, §8.3, §8.4](../architecture/execution-semantics.md).

## The problem

Retries, delay nodes, workflow deadlines and queue-wait limits are all "do X at time T". The
obvious implementations — `time.Sleep` in the worker, `time.AfterFunc` in the orchestrator, a
Redis sorted set — share one flaw: the intent exists only in a process or in a transport that the
architecture explicitly treats as lossy ([ADR-0003](../adr/0003-redis-streams-transport.md)).
A worker that sleeps before retrying also holds a concurrency slot and a lease while doing
nothing. And deciding _whether_ to retry is subtle: retrying a timed-out `POST` can charge a
customer twice.

## The design

1. A failed attempt that may be retried is written as node state `RETRY_WAIT` with
   `next_attempt_at` set, in the same fenced transaction that records the attempt's result.
   Delay nodes use the same column with state `WAITING`.
2. Nothing holds the timer. The orchestrator's timer loop polls for due rows every
   `ENGINE_TIMER_INTERVAL` (default `500ms`) and runs the ordinary `advance` for each execution.
3. `advance` turns a due `RETRY_WAIT` into `READY` (which dispatches a new attempt) and a due
   `WAITING` into `SUCCEEDED`.
4. All times come from the database clock (`statement_timestamp()`), never from a process.

```mermaid
stateDiagram-v2
    RUNNING --> RETRY_WAIT: retryable failure, attempts remain<br/>(next_attempt_at = db_now + backoff)
    RETRY_WAIT --> READY: timer loop, next_attempt_at <= db_now
    READY --> RUNNING: worker claim (attempt + 1)
    READY --> WAITING: delay node (next_attempt_at = db_now + durationMs)
    WAITING --> SUCCEEDED: timer loop
    RUNNING --> FAILED: permanent, or retries exhausted
    RUNNING --> TIMED_OUT: node timeout on the final attempt
```

## How the code implements it

### Classifying the failure

Every handler failure is a `nodes.Failure` with a `Class`
([`nodes.go`](../../services/engine/internal/nodes/nodes.go)): `retryable`, `permanent`,
`ambiguous` or `cancelled`, plus optional `RetryAfter` and a `Timeout` flag. The HTTP node's
status mapping (`classifyStatus` in [`http.go`](../../services/engine/internal/nodes/http.go))
shows the policy:

```go
func classifyStatus(status int, idempotent bool) *Failure {
    switch {
    case status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable:
        return fail(Retryable, "http-status", "the server responded %d", status)
    case status == http.StatusRequestTimeout || status >= 500:
        if idempotent {
            return fail(Retryable, "http-status", "the server responded %d", status)
        }
        return fail(Permanent, "http-status", "the server responded %d to a non-idempotent request; not retried automatically", status)
    case status >= 300 && status < 400:
        return fail(Permanent, "http-redirect", "the server responded %d; redirects are not followed", status)
    default:
        return fail(Permanent, "http-status", "the server responded %d", status)
    }
}
```

429 and 503 are retryable for every method because the server is saying the request was not
processed. 408 and 5xx are retryable only for idempotent requests — for a `POST` they are
permanent, because the server may have done the work before failing. Transport errors are split
by whether the request bytes were written (`httptrace.WroteRequest`): a connection failure before
writing is `retryable`; a failure after writing is `ambiguous` (see
[03](03-exactly-once-is-a-myth.md)). Expression errors, SSRF blocks, oversized responses and
redirects are permanent.

### Mapping a failure to a durable state

The worker turns the classified failure into an `orchestration.Outcome` (`Worker.outcome` in
[`worker.go`](../../services/engine/internal/execution/worker.go)):

```go
retryOrFinal := func(class string) orchestration.Outcome {
    final := orchestration.NodeFailed
    stat := "FAILED"
    if f.Timeout {
        final, stat = orchestration.NodeTimedOut, "TIMED_OUT"
    }
    if attemptsRemain {
        delay := workflow.RetryDelay(claim.Node.RetryPolicy, int(claim.Attempt), f.RetryAfter, nil)
        return orchestration.Outcome{State: orchestration.NodeRetryWait, Error: nodeErr, ErrorClass: class, RetryDelay: delay, AttemptStat: stat}
    }
    return orchestration.Outcome{State: final, Error: nodeErr, ErrorClass: class, AttemptStat: stat}
}
```

`claim.Attempt` is the attempt number assigned by the claim (`attempt = attempt + 1` in
`ClaimNodeExecution`), and `max_attempts` comes from the node's `retryPolicy.maxAttempts`
(default 1, bounded to 1–10 by the `node_executions_attempts` check constraint). A node timeout
on the last attempt is recorded as `TIMED_OUT` rather than `FAILED`. An `ambiguous` failure goes
through `retryOrFinal` only when `workflow.IsIdempotent(node)`; otherwise it becomes
`OUTCOME_UNKNOWN` and is never retried.

### Backoff, jitter and `Retry-After`

`workflow.RetryDelay` in [`policy.go`](../../services/engine/internal/workflow/policy.go)
computes the delay before retry _n_ (n = 1 is the second attempt):

```go
d := math.Min(maxDelay, initial*math.Pow(mult, float64(n-1)))
if jitter == "full" {
    if rnd != nil {
        d = rnd.Float64() * d
    } else {
        d = rand.Float64() * d //nolint:gosec // jitter does not need cryptographic randomness
    }
}
```

then honours a server's `Retry-After` and applies a floor:

```go
delay := time.Duration(d) * time.Millisecond
if retryAfter > 0 {
    ra := retryAfter
    if limit := time.Duration(maxDelay) * time.Millisecond; ra > limit {
        ra = limit
    }
    if ra > delay {
        delay = ra
    }
}
if delay < minRetryDelay {
    delay = minRetryDelay
}
return delay
```

With defaults (`initialDelayMs` 1000, `backoffMultiplier` 2, `maxDelayMs` 30000, `jitter` "full")
the ceiling grows 1 s, 2 s, 4 s … up to 30 s and the actual delay is uniform in `[0, ceiling)`.
Full jitter spreads retries from many executions that failed at the same moment (an upstream
outage) instead of synchronising them. `Retry-After` is parsed as seconds or an HTTP date
(`parseRetryAfter`) and wins over a shorter computed delay, but is clamped to `maxDelayMs` so a
hostile server cannot park a node for a day. The email node uses the same mechanism for its
per-workspace hourly rate limit (`RetryAfter = time.Minute`, class `retryable`).

### Persisting the retry time

`Engine.CompleteNode` in
[`worker_protocol.go`](../../services/engine/internal/orchestration/worker_protocol.go) converts the
relative delay into an absolute database time inside the fenced transaction:

```go
var finished, next *time.Time
if o.State == NodeRetryWait {
    next = ptrTime(t.now.Add(o.RetryDelay))
} else {
    finished = ptrTime(t.now)
}
```

`t.now` is the `statement_timestamp()` returned by the execution lock query, so a worker whose
clock is wrong cannot schedule a retry early or late. The same transaction finishes the
`node_attempts` row, writes `node.retry_scheduled` with `retryAt`, and inserts an
`execution.advance` outbox row. The `node_executions_wait_time` check constraint guarantees a
`RETRY_WAIT` or `WAITING` row always has `next_attempt_at`.

### The timer loop

`Engine.RunTimers` in [`reconcile.go`](../../services/engine/internal/orchestration/reconcile.go) is
scheduled by `app.Every` in [`cmd/orchestrator/main.go`](../../services/engine/cmd/orchestrator/main.go).
It finds candidate executions with bounded, index-backed scans from
[`executions.sql`](../../database/queries/executions.sql):

```sql
-- name: DueTimerExecutions :many
SELECT DISTINCT execution_id FROM node_executions
WHERE state IN ('RETRY_WAIT', 'WAITING') AND next_attempt_at <= statement_timestamp()
LIMIT $1;

-- name: DeadlineExecutions :many
SELECT id FROM executions
WHERE status IN ('RUNNING', 'CANCELLING') AND deadline_at <= statement_timestamp() AND stop_reason IS NULL
LIMIT $1;

-- name: ExpiredQueuedExecutions :many
SELECT id FROM executions
WHERE status = 'QUEUED' AND queue_expires_at <= statement_timestamp()
LIMIT $1;
```

The `node_executions_timers_idx` partial index (`WHERE state IN ('RETRY_WAIT', 'WAITING')`)
keeps the first scan cheap. Each candidate is then processed with
`advanceExecution(ctx, id, skipLocked=true, …)`: if another replica holds the execution lock, this
replica skips it instead of queueing behind it. Inside `advance`:

```go
switch n.State {
case NodeRetryWait:
    if t.ex.StopReason != nil {
        continue // cancelled below
    }
    n.set(NodeReady)
    n.ReadyAt = ptrTime(now)
    n.DispatchedAt = nil
    n.NextAttemptAt = nil
    if err := t.event("node.ready", id, n.Attempt+1, map[string]any{"reason": "retry"}); err != nil {
        return err
    }
```

A due delay becomes `SUCCEEDED` with output `{"delayedMs", "resumedAt"}`. Retries and delays are
ignored once a stop reason is set; the same `advance` call then cancels them.

### Deadlines and queue expiry

The same loop handles the two execution-level timers. `DeadlineExecutions` returns
`RUNNING`/`CANCELLING` executions whose `deadline_at` passed; `advance` calls
`setStop(TIMED_OUT)` with `workflow-timeout`, which cancels pending work and signals running
nodes. `ExpiredQueuedExecutions` returns `QUEUED` executions past `queue_expires_at` (set at
creation from `EXECUTION_MAX_QUEUE_WAIT_SECONDS` in the API or `EXECUTION_MAX_QUEUE_WAIT` in the
scheduler); `start` moves them to `TIMED_OUT` with `queue-timeout`.

## Failure scenarios

1. **Everything restarts during `RETRY_WAIT`.** The row says
   `state=RETRY_WAIT, next_attempt_at=T`. No process holds anything. After restart the first
   timer tick with `db_now >= T` makes the node `READY` and dispatches attempt 2. If the restart
   lasted past `T`, the retry runs immediately; it never runs before `T`.
2. **Two orchestrators tick at the same time.** Both see the execution in `DueTimerExecutions`.
   One takes the lock; the other's `LockExecutionSkipLocked` returns no row and it moves on. If
   the second gets the lock after the first committed, the node is already `READY` and nothing
   is due.
3. **Worker crashes while the retry delay is being computed.** Nothing was committed: the node
   is still `RUNNING` with a lease. Lease recovery (see [04](04-leases-and-fencing.md)) moves an
   idempotent node to `RETRY_WAIT` with `next_attempt_at = now` and marks the attempt
   `ABANDONED`, consuming one attempt.
4. **Cancellation during a retry wait.** The API sets `stop_reason`; the orchestrator's
   `Cancel` → `advance` moves the `RETRY_WAIT` node to `CANCELLED`. The due retry is never
   dispatched.
5. **Clock skew between hosts.** Irrelevant to timing: every comparison (`next_attempt_at <=
statement_timestamp()`) and every write uses the database clock.

## Guarantees and limits

- A retry or delay never fires early relative to the database clock; it may fire late by up to
  one timer interval plus processing time, or longer if no orchestrator is running.
- Attempts are bounded by `max_attempts` in the claim's `WHERE attempt < max_attempts`, so no
  combination of duplicate messages and recoveries can exceed the configured attempts.
- A delay is durable but not a precise scheduler; delays are capped at 7 days by the schema
  (`durationMs` maximum `604800000` in
  [`delay.v1.schema.json`](../../packages/workflow-schema/schema/nodes/delay.v1.schema.json)) and,
  in the demo profile, by `ENGINE_DEMO_MAX_DELAY`. Retry policy fields are bounded by
  [`workflow.v1.schema.json`](../../packages/workflow-schema/schema/workflow.v1.schema.json)
  (`maxAttempts` 1–10, `initialDelayMs`/`maxDelayMs` 100 ms–1 h, `backoffMultiplier` 1–10).
- Retries are per node attempt only. There is no automatic re-run of a whole failed execution;
  users re-run explicitly (`ExecutionsService.rerun`).

## Trade-offs and alternatives

- **Polling vs. push.** A 500 ms poll over a partial index is a small constant load and survives
  everything. A Redis delayed queue would be lower latency but would make Redis hold state.
- **Retry in the orchestrator, not the worker.** The worker returns immediately after recording
  `RETRY_WAIT`, freeing its slot and lease. The retry goes through normal dispatch, so it also
  respects the parallelism and per-workspace limits.
- **Full jitter vs. equal jitter.** Full jitter can produce very short delays; the 100 ms floor
  prevents a hot loop.

## How it is tested

- Unit: `TestRetryDelay` and `TestIsIdempotent` in
  [`policy_test.go`](../../services/engine/internal/workflow/policy_test.go);
  `TestHTTPRequestClassification` in [`nodes_test.go`](../../services/engine/internal/nodes/nodes_test.go).
- Integration ([`reliability_test.go`](../../services/engine/internal/itest/reliability_test.go)):
  `TestRetrySurvivesRestart` (stops all processes while the node is in `RETRY_WAIT`, asserts that
  `next_attempt_at` is persisted, restarts and expects 3 attempts and 2 `node.retry_scheduled`
  events), `TestDelaySurvivesRestart` (no orchestrator while `WAITING`: the node stays `WAITING`
  past its due time, then completes after restart with `delayedMs >= 2000`),
  `TestRetriesExhaustedAndPermanentErrors` (a 404 is attempted once despite `maxAttempts: 5`),
  `TestNodeTimeoutRetriesThenTimesOut`, `TestWorkflowDeadlineTimesOut`, and the `RETRY_WAIT` case
  of `TestCancellation`.
- Resilience ([`run.mjs`](../../tests/resilience/run.mjs)): `restart-during-retry-wait` and
  `restart-during-delay` restart the orchestrator and worker containers while the timer is
  pending. The recorded run in
  [`docs/verification/evidence/resilience-2026-12-12.json`](../verification/evidence/resilience-2026-12-12.json)
  reports both as passed.
- End-to-end: "a transient failure is retried with backoff and then succeeds" in
  [`02-execution-semantics.spec.ts`](../../tests/e2e/specs/02-execution-semantics.spec.ts).
