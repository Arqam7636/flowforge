# 04 — Worker leases, heartbeats and fencing tokens

> A worker that _thinks_ it owns a task is not the same as a worker that _does_. Leases decide
> who owns a running node; fencing tokens make sure a former owner can no longer write.

Normative spec: [`execution-semantics.md` §5, §8](../architecture/execution-semantics.md).
Decision: [ADR-0007 task leases and fencing](../adr/0007-task-leases-and-fencing.md).

## The problem

A node attempt runs for seconds or minutes outside any database transaction (holding a
transaction open across an HTTP call would pin a connection and its locks). During that time the
worker can crash, be partitioned from PostgreSQL, or stall in a long GC or VM pause. The system
must detect an abandoned attempt and hand the node to someone else, and it must survive the worst
case: the "dead" worker wakes up and tries to record its result after the node was already
recovered and maybe re-run. Detecting abandonment by time alone is unsafe; a pause can outlast
any timeout. The writes themselves must reject the stale owner.

## The design

- **Lease on the node row.** `node_executions` has `lease_owner`, `lease_expires_at` and
  `fencing_token`. The lease lives on the node row (1:1 with its active attempt), so claim,
  renewal, recovery and completion are all single-row compare-and-set statements.
- **Fencing token.** Every claim increments `fencing_token`. Every later write by the worker is
  conditional on `state = 'RUNNING' AND fencing_token = $token`. Zero rows affected means
  "you are no longer the owner": discard and acknowledge.
- **Heartbeat.** The worker renews the lease every `ENGINE_HEARTBEAT_INTERVAL` (default 10 s)
  for `ENGINE_LEASE_DURATION` (default 30 s). Configuration refuses a heartbeat longer than half
  the lease (`config.Load` in [`config.go`](../../services/engine/internal/config/config.go)), so one
  missed renewal does not lose the lease.
- **Recovery.** The reconciler resolves `RUNNING` nodes whose lease expired, conditional on the
  same token — so a worker that renewed in the meantime keeps its claim.
- **Database time only.** Lease grant, renewal and expiry checks all use `statement_timestamp()`.
- **Defense in depth.** Triggers reject illegal state transitions, rewriting terminal rows and
  decreasing fencing tokens, even if application code had a bug.

```mermaid
sequenceDiagram
    participant W1 as Worker 1 (stalls)
    participant P as PostgreSQL
    participant R as Reconciler
    participant W2 as Worker 2
    W1->>P: claim: READY→RUNNING, attempt=1, token=1, lease=now+30s
    Note over W1: GC pause / partition — no heartbeats
    R->>P: lease_expires_at < now AND token=1 → RETRY_WAIT, attempt 1 ABANDONED
    R->>P: (timer) RETRY_WAIT → READY, dispatch
    W2->>P: claim: READY→RUNNING, attempt=2, token=2
    W2->>P: complete WHERE token=2 → SUCCEEDED
    W1->>P: complete WHERE token=1 → 0 rows
    Note over W1: log stale_result_discarded, increment metric, XACK
```

## How the code implements it

### Claim

`Engine.ClaimNode` in [`worker_protocol.go`](../../services/engine/internal/orchestration/worker_protocol.go)
locks the execution row, returns `ClaimObsolete` if the execution is not `RUNNING` or already
has a stop reason, enforces the per-workspace running-node limit (`ClaimBackpressure`), and runs:

```sql
-- name: ClaimNodeExecution :one
UPDATE node_executions
SET state = 'RUNNING', attempt = attempt + 1, fencing_token = fencing_token + 1,
    lease_owner = sqlc.arg(worker_id),
    lease_expires_at = statement_timestamp() + make_interval(secs => sqlc.arg(lease_seconds)::double precision),
    started_at = coalesce(started_at, statement_timestamp())
WHERE id = sqlc.arg(id) AND execution_id = sqlc.arg(execution_id) AND state = 'READY' AND attempt < max_attempts
RETURNING node_id, node_type, type_version, attempt, max_attempts, fencing_token, workspace_id;
```

In the same transaction it inserts the `node_attempts` row (with the token and worker id) and a
`node.started` event. `attempt < max_attempts` is a hard upper bound: no sequence of duplicate
messages and recoveries can run a node more often than its retry policy allows. The
`node_executions_running_lease` check constraint requires `lease_owner` and `lease_expires_at` on
every `RUNNING` row.

### Heartbeat

Renewal is the one write that does not take the execution lock (it is a single-row
compare-and-set). It returns the execution's `stop_reason` in the same round trip:

```sql
-- name: RenewLease :one
UPDATE node_executions n
SET lease_expires_at = statement_timestamp() + make_interval(secs => sqlc.arg(lease_seconds)::double precision)
FROM executions e
WHERE n.id = sqlc.arg(id) AND n.state = 'RUNNING' AND n.fencing_token = sqlc.arg(fencing_token)
  AND e.id = n.execution_id
RETURNING e.stop_reason;
```

`Worker.heartbeat` in [`worker.go`](../../services/engine/internal/execution/worker.go) acts on the
answer:

```go
stop, lost, err := w.engine.RenewLease(ctx, t.claim.NodeExecutionID, t.claim.FencingToken, w.opts.LeaseDuration)
switch {
case err != nil:
    log.Warn("lease renewal failed", "error", err)
case lost:
    log.Warn("lease lost; cancelling handler")
    t.cancel(errLeaseLost)
    return
case stop != nil:
    log.Info("execution stopping; cancelling handler", "reason", *stop)
    t.cancel(nodes.ErrStopRequested)
    return
}
```

`RenewLease` reports `lost` when the update matched no row — the token changed or the node is no
longer `RUNNING`. The handler's context is cancelled with `errLeaseLost`, so an in-flight HTTP call
is aborted. A transient database error only logs a warning and keeps the current lease; if errors
persist past the lease, recovery takes over. Renewal is also triggered early by the `ff:cancel`
pub/sub hint (`subscribeCancels` pokes the task), which is how cancellation reaches a running
handler within one round trip instead of one heartbeat interval. The hint is never trusted on its
own: the heartbeat re-reads `stop_reason` from PostgreSQL.

### Fenced completion

```sql
-- name: CompleteNodeExecution :execrows
UPDATE node_executions
SET state = sqlc.arg(new_state), output = sqlc.arg(output), error = sqlc.arg(error),
    finished_at = sqlc.narg(finished_at), next_attempt_at = sqlc.narg(next_attempt_at),
    lease_owner = NULL, lease_expires_at = NULL, dispatched_at = NULL
WHERE id = sqlc.arg(id) AND state = 'RUNNING' AND fencing_token = sqlc.arg(fencing_token);
```

`Engine.CompleteNode` runs it under the execution lock. Zero rows sets `stale = true`; nothing else
is written (no attempt update, no event, no outbox row), the effect increments
`flowforge_stale_results_discarded_total`, and `Worker.execute` logs `stale_result_discarded` and
acknowledges the message.

### Lease recovery

`Engine.Reconcile` finds candidates with `ExpiredLeaseExecutions` (`state = 'RUNNING' AND
lease_expires_at < statement_timestamp()`, backed by the partial index
`node_executions_leases_idx`) and calls `recoverLeases` per execution, under
`LockExecutionSkipLocked`. The write is conditional on the lease still being expired _and_ the
token unchanged:

```sql
-- name: RecoverExpiredNode :execrows
UPDATE node_executions
SET state = sqlc.arg(new_state), lease_owner = NULL, lease_expires_at = NULL,
    next_attempt_at = sqlc.arg(next_attempt_at), finished_at = sqlc.arg(finished_at),
    error = sqlc.arg(error), dispatched_at = NULL
WHERE id = sqlc.arg(id) AND state = 'RUNNING' AND fencing_token = sqlc.arg(fencing_token)
  AND lease_expires_at < statement_timestamp();
```

The new state comes from `leaseRecoveryOutcome` in
[`reconcile.go`](../../services/engine/internal/orchestration/reconcile.go): `CANCELLED` if the
execution is stopping; `OUTCOME_UNKNOWN` for non-idempotent operations; `RETRY_WAIT` with
`next_attempt_at = now` if attempts remain; otherwise `FAILED` with `lease-expired`. The attempt
row becomes `ABANDONED` (`AbandonAttempt`), and two events are written: `recovery.lease_expired`
(with `previousOwner` and `resolution`) and the matching `node.*` event. Recovery does not
increment `fencing_token`; it moves the node out of `RUNNING`, which already fails the stale
worker's `state = 'RUNNING'` predicate. The next claim increments the token.

### Triggers as defense in depth

The `node_executions_transition_guard` trigger (function `node_executions_guard_transition` in
[`00003_execution_engine.sql`](../../database/migrations/00003_execution_engine.sql)) enforces three
invariants on every `UPDATE`, regardless of which code path issued it:

```sql
IF NOT node_state_transition_allowed(OLD.state, NEW.state) THEN
    RAISE EXCEPTION 'illegal node transition % -> % (node_execution=%)', OLD.state, NEW.state, OLD.id
        USING ERRCODE = 'check_violation';
END IF;
IF OLD.state IN ('SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED', 'TIMED_OUT', 'OUTCOME_UNKNOWN')
   AND (NEW.output IS DISTINCT FROM OLD.output
        OR NEW.error IS DISTINCT FROM OLD.error
        OR NEW.finished_at IS DISTINCT FROM OLD.finished_at
        OR NEW.attempt IS DISTINCT FROM OLD.attempt) THEN
    RAISE EXCEPTION 'terminal node execution % cannot be rewritten', OLD.id USING ERRCODE = 'check_violation';
END IF;
IF NEW.fencing_token < OLD.fencing_token THEN
    RAISE EXCEPTION 'fencing token for % cannot decrease', OLD.id USING ERRCODE = 'check_violation';
END IF;
```

`node_state_transition_allowed` lists the legal edges (for example `RETRY_WAIT → RUNNING` is not
legal; a retried node must pass through `READY` and a claim). The `executions_transition_guard`
trigger does the same for executions and makes `stop_reason` write-once.

### Database time

`LockExecution` returns `statement_timestamp()` as `db_now`; claims and renewals compute
`lease_expires_at = statement_timestamp() + lease`; recovery compares with
`statement_timestamp()`. `statement_timestamp()` rather than `now()` (transaction start) is used
so that a lease granted late in a transaction is measured from when it was granted. No process
clock participates, so clock skew between worker hosts cannot make a lease look expired early.
Each pgx pool also sets `statement_timeout = 30000` and
`idle_in_transaction_session_timeout = 60000` (`persistence.Open` in
[`db.go`](../../services/engine/internal/persistence/db.go)), so a stalled process cannot hold the
execution lock indefinitely.

## Failure scenarios

1. **Worker SIGKILLed mid-request (idempotent node).** No more heartbeats. After at most
   `ENGINE_LEASE_DURATION` plus one reconcile interval (default 5 s), `recoverLeases` moves the
   node to `RETRY_WAIT` with `next_attempt_at = now`; the timer loop re-dispatches it; another
   worker runs attempt 2. The stream entry of the dead worker is still pending and is later
   reclaimed by `XAUTOCLAIM`; its claim finds the node no longer `READY` with the old attempt and
   it is acknowledged as obsolete — or, if the node is `READY` again at that moment, it simply
   serves as the dispatch for the next attempt.
2. **Stale worker wakes up.** Covered by the sequence diagram. Its `CompleteNode` affects zero
   rows. Even a bypass of the application — a raw `UPDATE … SET state='FAILED'` on the now
   `SUCCEEDED` row — is rejected by the trigger.
3. **Worker renews just before recovery runs.** Recovery's `UPDATE … AND lease_expires_at <
statement_timestamp()` no longer matches; the worker keeps the node. Both statements run under
   row-level locking on the same row, so one sees the other's result.
4. **Partition between worker and PostgreSQL, but the HTTP call succeeds.** The worker cannot
   renew and cannot complete (`CompleteNode` retries 5 times with backoff, then gives up without
   acknowledging). Recovery treats the node as abandoned. For a non-idempotent node the result is
   `OUTCOME_UNKNOWN`; the real outcome is visible only in the external system.
5. **Graceful shutdown.** On SIGTERM the worker stops reading and waits up to
   `ENGINE_SHUTDOWN_GRACE` (25 s). Attempts still running are cancelled with `errShutdown`, record
   nothing, are not acknowledged, and are lease-recovered like a crash.

## Guarantees and limits

- At most one worker's result is recorded per attempt, and a recorded terminal result is never
  overwritten.
- Leases bound detection time, not execution time: a node may legitimately run for its whole
  timeout as long as heartbeats succeed.
- Fencing protects FlowForge's state, not the outside world: a stale worker's HTTP request may
  already have reached its destination (see [03](03-exactly-once-is-a-myth.md)).
- Two workers can briefly execute the _same node_ concurrently (the stalled one and its
  replacement). Only one can record a result.

## Trade-offs and alternatives

- **Redis-based locks (Redlock-style)** were not used: correctness would then depend on Redis
  durability and clocks, contradicting "PostgreSQL is the source of truth"
  ([ADR-0002](../adr/0002-postgresql-source-of-truth.md)).
- **Lease length.** A longer lease tolerates longer pauses but delays recovery after real crashes.
  30 s / 10 s are defaults; both are configurable.
- **Heartbeat cost.** One small `UPDATE` per running node per interval. With
  `WORKER_CONCURRENCY = 16` this is at most 16 statements per 10 s per worker process.

## How it is tested

- Integration: `TestStaleWorkerIsFencedOut` claims a node directly with a one-second lease, lets
  the reconciler recover it and a healthy worker finish it, then calls `CompleteNode` with the
  stale claim and asserts it was discarded, the state stayed `SUCCEEDED`, one attempt is
  `ABANDONED` and one `recovery.lease_expired` event exists
  ([`reliability_test.go`](../../services/engine/internal/itest/reliability_test.go)).
  `TestFaultStallBeforeCompleteIsFencedOut` ([`faults_test.go`](../../services/engine/internal/itest/faults_test.go))
  does the same through the real worker with the `worker.stall_before_complete` fault.
  `TestLeaseExpiryOnNonIdempotentNodeIsOutcomeUnknown` covers the non-idempotent branch;
  `TestTerminalStateStability` checks the triggers reject direct rewrites.
- Unit: `TestHeartbeatMustBeLessThanHalfLease` in
  [`config_test.go`](../../services/engine/internal/config/config_test.go).
- Resilience ([`run.mjs`](../../tests/resilience/run.mjs)): `worker-killed-mid-node` (first attempt
  `ABANDONED`, second `SUCCEEDED`) and `stale-worker-fenced` (checks the late result did not change
  output or `finishedAt`, and that worker logs contain `stale_result_discarded`).
