# Execution semantics (normative)

This document is the contract between the control plane (`apps/api`), the execution plane
(`services/engine`: orchestrator + worker) and the web UI. Code that disagrees with this
document is a bug in one or the other; fix whichever is wrong and keep them in sync.

Related: [`expressions.md`](expressions.md), [`data-model.md`](data-model.md),
[ADR-0004](../adr/0004-transactional-outbox-and-reconciliation.md),
[ADR-0006](../adr/0006-at-least-once-delivery.md), [ADR-0007](../adr/0007-task-leases-and-fencing.md).

## 1. Guarantees in one paragraph

PostgreSQL is the source of truth. Every state change that needs asynchronous follow-up is
committed together with an outbox row. Redis Streams deliver those messages **at least once**.
Every consumer is idempotent with respect to durable state: duplicate or stale messages cause no
duplicate state transitions. Node handlers may still execute more than once (worker crash,
lease expiry), so external side effects are **at-least-once for idempotent operations** and
**at-most-once-then-`OUTCOME_UNKNOWN` for non-idempotent operations**. Exactly-once external
side effects are not claimed.

## 2. Workflow execution states

| Status       | Meaning                                                                     | Terminal |
| ------------ | --------------------------------------------------------------------------- | -------- |
| `QUEUED`     | Durable record exists; waiting for the orchestrator to start it.            | no       |
| `RUNNING`    | Nodes are being scheduled. `stop_reason` may be set while winding down.     | no       |
| `CANCELLING` | A user cancellation was accepted; waiting for running nodes to resolve.     | no       |
| `SUCCEEDED`  | Every node is terminal and no active node failed.                           | yes      |
| `FAILED`     | A node failed permanently (fail-fast), or the execution could not start.    | yes      |
| `CANCELLED`  | Cancelled by a user; all nodes resolved.                                    | yes      |
| `TIMED_OUT`  | The workflow deadline (or the queue-wait limit) passed; all nodes resolved. | yes      |

```mermaid
stateDiagram-v2
    [*] --> QUEUED
    QUEUED --> RUNNING: orchestrator start (limits permit)
    QUEUED --> CANCELLED: cancel before start
    QUEUED --> TIMED_OUT: queue_expires_at passed
    QUEUED --> FAILED: version unusable at start
    RUNNING --> CANCELLING: user cancel (stop_reason=CANCELLED)
    RUNNING --> SUCCEEDED: all nodes terminal, no failure
    RUNNING --> FAILED: stop_reason=FAILED and no RUNNING nodes
    RUNNING --> TIMED_OUT: stop_reason=TIMED_OUT and no RUNNING nodes
    CANCELLING --> CANCELLED: no RUNNING nodes remain
```

The allowed transitions are also enforced by the `executions_guard_transition` trigger.

### Stop reasons

`executions.stop_reason` is **write-once** (trigger-enforced). Whichever stop condition commits
first wins:

- `CANCELLED` — user request. Status becomes `CANCELLING` in the same transaction.
- `FAILED` — fail-fast after an active node reached `FAILED`, `TIMED_OUT` or `OUTCOME_UNKNOWN`.
  Status stays `RUNNING` while running nodes wind down.
- `TIMED_OUT` — `deadline_at` passed. Status stays `RUNNING` while winding down.

Once `stop_reason` is set: no node may become `READY`; `PENDING`, `READY`, `RETRY_WAIT` and
`WAITING` nodes are moved to `CANCELLED`; `RUNNING` nodes receive a cancellation signal and are
resolved by their worker (or by lease expiry). When no node is `RUNNING`, the execution is
finalized with the terminal status named by `stop_reason`. A cancel request against an
execution that already has a different stop reason is answered with `409 Conflict`
(`execution-already-stopping`).

## 3. Node execution states

| State             | Meaning                                                               | Terminal |
| ----------------- | --------------------------------------------------------------------- | -------- |
| `PENDING`         | Some incoming edge is unresolved.                                     | no       |
| `READY`           | Dependencies satisfied; a dispatch message exists or will be sent.    | no       |
| `RUNNING`         | Claimed by a worker holding a lease (`lease_owner`, `fencing_token`). | no       |
| `RETRY_WAIT`      | Failed retryably; `next_attempt_at` holds the durable retry time.     | no       |
| `WAITING`         | Delay node; `next_attempt_at` holds the durable wake-up time.         | no       |
| `SUCCEEDED`       | Output recorded.                                                      | yes      |
| `FAILED`          | Permanent error or retries exhausted.                                 | yes      |
| `SKIPPED`         | Every incoming edge was inactive (branch not taken).                  | yes      |
| `CANCELLED`       | Resolved because the execution stopped.                               | yes      |
| `TIMED_OUT`       | Node timeout on the final permitted attempt.                          | yes      |
| `OUTCOME_UNKNOWN` | A non-idempotent side effect may or may not have happened.            | yes      |

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> READY: all incoming resolved, >=1 active
    PENDING --> SKIPPED: all incoming inactive
    PENDING --> SUCCEEDED: trigger node at start
    PENDING --> CANCELLED: execution stopping
    READY --> RUNNING: worker claim (fencing_token+1)
    READY --> WAITING: delay node scheduled
    READY --> CANCELLED: execution stopping
    READY --> FAILED: rejected by deployment policy (e.g. demo delay cap)
    RUNNING --> SUCCEEDED
    RUNNING --> FAILED
    RUNNING --> TIMED_OUT
    RUNNING --> OUTCOME_UNKNOWN
    RUNNING --> CANCELLED
    RUNNING --> RETRY_WAIT: retryable error, attempts remain
    RETRY_WAIT --> READY: next_attempt_at reached
    RETRY_WAIT --> CANCELLED
    WAITING --> SUCCEEDED: wake-up time reached
    WAITING --> CANCELLED
```

A transaction may move a node through several states in memory (e.g. `PENDING → READY →
WAITING` for a delay node); the orchestrator persists each hop in order, so every write is a
legal edge of the trigger-enforced state machine.

Terminal rows are immutable (`output`, `error`, `finished_at`, `attempt` cannot change), and the
fencing token can only increase. Both are enforced by the `node_executions_guard_transition`
trigger.

## 4. Who performs which transition

| Transition                                                                                     | Performed by                                        |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| INSERT execution (`QUEUED`) + `execution.queued` event + `execution.start` outbox              | API (manual, webhook, re-run), scheduler (schedule) |
| Request cancellation (`stop_reason=CANCELLED`, `CANCELLING` or direct `CANCELLED` if `QUEUED`) | API                                                 |
| `QUEUED → RUNNING`, initialize node/edge rows, trigger node `SUCCEEDED`                        | orchestrator (`start`)                              |
| Edge resolution, `PENDING → READY/SKIPPED`, dispatch outbox, finalization                      | orchestrator (`advance`)                            |
| `READY → RUNNING` (claim), lease renewal                                                       | worker                                              |
| `RUNNING → terminal / RETRY_WAIT` (fenced)                                                     | worker                                              |
| `RUNNING → RETRY_WAIT/FAILED/OUTCOME_UNKNOWN/CANCELLED` after lease expiry                     | orchestrator (reconciler)                           |
| `RETRY_WAIT → READY`, `WAITING → SUCCEEDED`, deadlines                                         | orchestrator (timers)                               |
| Outbox publication state, dead letters                                                         | orchestrator (relay)                                |
| Schedule `next_fire_at`, `scheduled_occurrences`                                               | orchestrator (scheduler)                            |

## 5. Locking protocol

Every transaction that changes an execution's state (including node and edge rows of that
execution) **first** takes `SELECT … FROM executions WHERE id = $1 FOR UPDATE`. This serializes
all writers of one execution, makes event sequence allocation trivially gap-free, and makes
"read the graph, decide, write" logic race-free. Different executions proceed in parallel.

Exceptions, each a single-row compare-and-set that does not need the execution lock:

- Worker lease renewal: `UPDATE node_executions SET lease_expires_at = now() + $d WHERE id = $1
AND state = 'RUNNING' AND fencing_token = $token RETURNING (SELECT stop_reason …)`.

Lock ordering when more than one execution is touched (reconciliation batches): process
executions one at a time, each in its own transaction. Batch scans use
`FOR UPDATE SKIP LOCKED` so replicas partition work instead of blocking each other.

All time comparisons for leases, timers, deadlines and schedules use the database clock, never
the process clock. The engine uses `statement_timestamp()` (not the transaction-start `now()`)
so that a lease granted late in a transaction is measured from when it was granted; the
execution lock query returns this timestamp and it is used for every timestamp written in that
transaction.

## 6. Messages

Outbox topics map to Redis streams:

| Outbox topic        | Stream            | Consumer group | Consumer     |
| ------------------- | ----------------- | -------------- | ------------ |
| `execution.start`   | `ff:orchestrator` | `orchestrator` | orchestrator |
| `execution.advance` | `ff:orchestrator` | `orchestrator` | orchestrator |
| `execution.cancel`  | `ff:orchestrator` | `orchestrator` | orchestrator |
| `node.dispatch`     | `ff:tasks`        | `workers`      | worker       |

Stream entries have a single field `m` containing compact JSON (schema:
`packages/workflow-schema/schema/queue-message.v1.schema.json`):

```json
{
  "v": 1,
  "type": "node.dispatch",
  "executionId": "…",
  "nodeExecutionId": "…",
  "attempt": 2,
  "outboxId": "123",
  "traceparent": "00-…"
}
```

Messages carry identifiers only — never credentials, inputs or outputs. Consumers treat them as
untrusted: invalid JSON or unknown versions are dead-lettered and acknowledged.

`execution.cancel` is additionally broadcast on the Redis pub/sub channel `ff:cancel` (best
effort) so workers can interrupt in-flight handlers immediately; the durable path is lease
renewal, which returns the execution's `stop_reason`.

Execution events are announced (best effort, after commit) on pub/sub channel
`ff:execution-events` with the execution id as payload; SSE readers use it only as a wake-up and
always read the durable `execution_events` table.

## 7. Orchestrator algorithms

### 7.1 `start(executionId)`

1. Lock the execution. If status is not `QUEUED`, ack (duplicate/obsolete).
2. Enforce limits inside the transaction: lock the workspace row (`FOR UPDATE`), count
   `RUNNING`/`CANCELLING` executions in the workspace; if at `max_concurrent_executions`, or the
   global running count is at `ENGINE_GLOBAL_MAX_RUNNING_EXECUTIONS`, leave it `QUEUED` (the
   reconciler retries) and ack.
3. Load the immutable version, re-validate the definition with the Go validator. If invalid:
   `QUEUED → FAILED` with error `invalid-definition`.
4. Insert one `node_executions` row per node and one `execution_edges` row per edge
   (`ON CONFLICT DO NOTHING`, so a partially-applied earlier attempt cannot duplicate rows — it
   cannot exist anyway because this is one transaction).
5. Trigger node → `SUCCEEDED` with output = `executions.trigger_input` **verbatim**. Producers
   therefore store the final trigger payload shape (see `expressions.md §2`): manual
   `{"body": <input>}`, webhook `{"body", "headers", "query", "receivedAt"}`, schedule
   `{"body": {}, "scheduledFor", "firedAt"}`.
6. `QUEUED → RUNNING`, `started_at = now()`, `deadline_at = now() + settings.timeoutMs`
   (default 24 h).
7. Run `advance` logic in the same transaction; emit events.

### 7.2 `advance(executionId)`

Runs under the execution lock and is purely a function of durable state, so duplicate
`execution.advance` messages are harmless.

1. If terminal: ack.
2. **Propagate**: for each terminal node with `propagated_at IS NULL`, ordered by node id:
   - `SUCCEEDED`: outgoing edges whose `source_handle` is in the node's selected handles become
     `ACTIVE`, the rest `INACTIVE`. Selected handles: condition → `["true"]` or `["false"]` from
     `output.result`; every other node → all of its handles.
   - any other terminal state: all outgoing edges `INACTIVE`.
   - Set `propagated_at`.
   - If the node is `FAILED`, `TIMED_OUT` or `OUTCOME_UNKNOWN` and `stop_reason` is null, set
     `stop_reason = 'FAILED'` and `error = {code:'node-failed', nodeId}`.
3. If `stop_reason` is set: cancel non-running, non-terminal nodes (`PENDING`, `READY`,
   `RETRY_WAIT`, `WAITING` → `CANCELLED`, propagated immediately) and go to step 6.
4. **Activate**: for each `PENDING` node whose incoming edges are all resolved:
   - ≥ 1 `ACTIVE` → `READY` (`ready_at = now()`);
   - all `INACTIVE` → `SKIPPED` (then propagate it; loop until fixpoint — bounded by node count).
5. **Dispatch**: among `READY` nodes with `dispatched_at IS NULL`, in node-id order, dispatch
   while the number of `RUNNING` + dispatched `READY` nodes is below
   `settings.maxParallelNodes` (default 8, capped by `ENGINE_MAX_PARALLEL_NODES_PER_EXECUTION`):
   - delay node: `READY → WAITING`, `next_attempt_at = now() + durationMs` (no worker involved);
   - otherwise set `dispatched_at = now()` and insert outbox `node.dispatch`.
6. **Finalize**: if no node is `RUNNING` and either every node is terminal or `stop_reason` is
   set: compute the terminal status (`stop_reason`, else `SUCCEEDED`), set `finished_at`, emit
   the terminal event.
7. Update `last_progress_at` if anything changed.

Complexity: each advance is O(V + E) over the execution's rows, with V ≤ 100 and E ≤ 200 by
default limits; rows are read with one indexed query per table.

### 7.3 Timers (polled every `ENGINE_TIMER_INTERVAL`, default 500 ms)

Each loop selects due rows with `FOR UPDATE SKIP LOCKED LIMIT n` to find candidate executions,
then handles each execution in its own locked transaction:

- `RETRY_WAIT` with `next_attempt_at <= now()` → `READY` (`dispatched_at = NULL`), then advance.
- `WAITING` with `next_attempt_at <= now()` → `SUCCEEDED` with output
  `{"delayedMs": …, "resumedAt": …}`, then advance.
- `RUNNING`/`CANCELLING` with `deadline_at <= now()` and no stop reason → `stop_reason =
'TIMED_OUT'`, then advance (which cancels pending work and signals running nodes).
- `QUEUED` with `queue_expires_at <= now()` → `TIMED_OUT`.

### 7.4 Reconciler (every `ENGINE_RECONCILE_INTERVAL`, default 5 s)

Recovers from lost messages and crashed processes without trusting Redis:

| Condition                                                                                                                               | Action                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `QUEUED` for longer than `ENGINE_REDISPATCH_AFTER` (default 10 s)                                                                       | run `start` directly (oldest first; a no-op while limits are reached) |
| `READY` with `dispatched_at < now() - ENGINE_REDISPATCH_AFTER`                                                                          | re-insert outbox `node.dispatch`, bump `dispatched_at`                |
| `RUNNING` node with `lease_expires_at < now()`                                                                                          | lease recovery (§8.3)                                                 |
| `RUNNING`/`CANCELLING` execution with unpropagated terminal nodes, or `last_progress_at` older than `ENGINE_STALL_AFTER` (default 30 s) | insert outbox `execution.advance`                                     |
| Outbox rows published more than `ENGINE_REDISPATCH_AFTER` ago whose work is still pending                                               | covered by the rows above (state-based, not message-based)            |

Recovery actions write an execution event (`recovery.redispatched`, `recovery.lease_expired`)
so the timeline shows why work was recovered. Re-dispatch is bounded: a node is re-dispatched at
most once per `ENGINE_REDISPATCH_AFTER` window, and recovery never changes `attempt` counts
except through the lease-recovery rules below, so it cannot loop forever.

## 8. Worker protocol

### 8.1 Claim

On `node.dispatch` the worker runs one transaction:

```sql
-- lock execution (FOR UPDATE), then:
UPDATE node_executions
   SET state = 'RUNNING', attempt = attempt + 1, fencing_token = fencing_token + 1,
       lease_owner = $worker, lease_expires_at = now() + $lease, started_at = coalesce(started_at, now())
 WHERE id = $node_execution_id AND state = 'READY' AND attempt < max_attempts
   AND (SELECT stop_reason FROM executions WHERE id = $execution_id) IS NULL
RETURNING attempt, fencing_token;
```

plus an `INSERT node_attempts (status='RUNNING')` and a `node.started` event. Zero rows → the
message is a duplicate or obsolete: **ack without executing**. Before claiming, the worker also
enforces `ENGINE_WORKSPACE_MAX_RUNNING_NODES` by counting `RUNNING` nodes for the workspace
inside the same transaction; if over the limit it does not claim, does not ack, and lets the
message be redelivered: it stays pending and is reclaimed with `XAUTOCLAIM` after
`ENGINE_CLAIM_IDLE` (default 60 s); the reconciler also redispatches READY nodes. Messages
delivered more than `ENGINE_MAX_DELIVERIES` times, and messages that fail schema validation, are
written to `queue_dead_letters` and acknowledged.

Worker shutdown: on SIGTERM a worker stops reading, lets in-flight attempts finish for
`ENGINE_SHUTDOWN_GRACE`, then abandons the rest without acknowledging; their leases expire and
the reconciler resolves them (§8.3 lease recovery).

### 8.2 Execute

The handler runs **outside** any database transaction with a context whose deadline is the node
timeout. Inputs are resolved from durable rows (trigger output, ancestor outputs, variables)
using the expression resolver. A heartbeat goroutine renews the lease every
`ENGINE_HEARTBEAT_INTERVAL` (default lease 30 s, heartbeat 10 s); if renewal returns zero rows
(lease lost / fenced out) or reports `stop_reason`, the handler context is cancelled.

### 8.3 Complete (fenced)

```sql
-- lock execution (FOR UPDATE), then:
UPDATE node_executions SET state = $new_state, output = $o, error = $e, finished_at = …,
       lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = $retry_at
 WHERE id = $id AND state = 'RUNNING' AND fencing_token = $token;
```

Zero rows means the worker was fenced out (lease expired and the node was recovered, or the
execution was finalized). The worker records nothing else, logs `stale_result_discarded`,
increments a metric and acks. On success, the same transaction updates the `node_attempts` row,
writes events and inserts outbox `execution.advance`. Only after commit is the stream message
acked.

Result → new state:

| Handler outcome                                                                | Attempts remain | New state                                                                              |
| ------------------------------------------------------------------------------ | --------------- | -------------------------------------------------------------------------------------- |
| success                                                                        | –               | `SUCCEEDED`                                                                            |
| retryable error                                                                | yes             | `RETRY_WAIT` (`next_attempt_at` = backoff, honoring `Retry-After` within `maxDelayMs`) |
| retryable error                                                                | no              | `FAILED`                                                                               |
| node timeout, operation idempotent                                             | yes / no        | `RETRY_WAIT` / `TIMED_OUT`                                                             |
| permanent error                                                                | –               | `FAILED`                                                                               |
| ambiguous error (request may have been processed) and operation non-idempotent | –               | `OUTCOME_UNKNOWN`                                                                      |
| cancelled because `stop_reason` set                                            | –               | `CANCELLED`                                                                            |

Lease recovery (reconciler) for a `RUNNING` node whose lease expired:

- execution has `stop_reason` → `CANCELLED`;
- node operation idempotent and attempts remain → `RETRY_WAIT` (`next_attempt_at = now()`);
- idempotent, no attempts remain → `FAILED` (`lease-expired`);
- non-idempotent (email, POST/PATCH without `idempotent: true`) → `OUTCOME_UNKNOWN`.

The abandoned `node_attempts` row is marked `ABANDONED`.

### 8.4 Retry delay

`delay(n) = min(maxDelayMs, initialDelayMs × backoffMultiplier^(n−1))` for the n-th retry, then
full jitter (`uniform(0, delay)`) when `jitter = "full"` (default), floored at 100 ms. Defaults:
`maxAttempts = 1`, `initialDelayMs = 1000`, `maxDelayMs = 30000`, `backoffMultiplier = 2`.

## 9. Event types

Persisted in `execution_events` (ordered by `seq`) and streamed over SSE:

`execution.queued`, `execution.started`, `execution.cancel_requested`, `execution.stopping`,
`execution.succeeded`, `execution.failed`, `execution.cancelled`, `execution.timed_out`,
`node.ready`, `node.started`, `node.succeeded`, `node.failed`, `node.retry_scheduled`,
`node.waiting`, `node.skipped`, `node.cancelled`, `node.timed_out`, `node.outcome_unknown`,
`node.log`, `recovery.redispatched`, `recovery.lease_expired`.

Payloads are small JSON objects (≤ 16 KiB) containing state, attempt, timestamps and sanitized
error summaries — never node outputs (clients fetch outputs via the nodes endpoint).

## 10. Limits (defaults; operator-configurable)

| Limit                            | Default         | Variable                                  |
| -------------------------------- | --------------- | ----------------------------------------- |
| Nodes per workflow               | 100             | `WORKFLOW_MAX_NODES`                      |
| Edges per workflow               | 200             | `WORKFLOW_MAX_EDGES`                      |
| Trigger input / webhook body     | 256 KiB         | `EXECUTION_MAX_INPUT_BYTES`               |
| Node output                      | 256 KiB         | `ENGINE_MAX_OUTPUT_BYTES`                 |
| Expression depth                 | 16              | fixed                                     |
| Workflow timeout                 | 24 h (max 30 d) | `settings.timeoutMs`                      |
| Queue wait before `TIMED_OUT`    | 1 h             | `EXECUTION_MAX_QUEUE_WAIT`                |
| Parallel nodes per execution     | 8               | `ENGINE_MAX_PARALLEL_NODES_PER_EXECUTION` |
| Running executions per workspace | 20              | `workspaces.max_concurrent_executions`    |
| Running executions globally      | 500             | `ENGINE_GLOBAL_MAX_RUNNING_EXECUTIONS`    |
| Running nodes per workspace      | 50              | `ENGINE_WORKSPACE_MAX_RUNNING_NODES`      |
| Worker concurrency (per process) | 16              | `WORKER_CONCURRENCY`                      |
