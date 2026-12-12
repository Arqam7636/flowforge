# 01 — The DAG execution engine

> How one workflow execution moves from `QUEUED` to a terminal status, and why every step is a
> small, idempotent PostgreSQL transaction instead of an in-memory scheduler.

Normative spec: [`execution-semantics.md` §5, §7](../architecture/execution-semantics.md).
Decisions: [ADR-0005](../adr/0005-dag-execution-model.md), [ADR-0002](../adr/0002-postgresql-source-of-truth.md).

## The problem

A workflow is a directed acyclic graph: one trigger, nodes, and edges that carry a `sourceHandle`
(a condition node has `true`/`false` handles, everything else has `out`). The engine has to:

- run independent branches in parallel, but never more than a configured number at once;
- skip branches that a condition did not select, _transitively_, without deadlocking a
  downstream merge that waits for both branches;
- stop the whole execution as soon as one node fails permanently (fail-fast);
- finish exactly once with a well-defined terminal status;
- do all of this while several orchestrator replicas receive duplicate, late or reordered
  messages, and while processes crash at arbitrary points.

The last requirement drives the design. If graph progress lived in an orchestrator's memory, a
crash would lose it and two replicas would disagree about it.

## The design in one paragraph

The graph's runtime state is three tables: one `executions` row, one `node_executions` row per
node and one `execution_edges` row per edge (`UNRESOLVED`/`ACTIVE`/`INACTIVE`), created by
`start` and defined in [`00003_execution_engine.sql`](../../database/migrations/00003_execution_engine.sql).
Every decision is made by a pure function of those rows, `advance`, executed inside one
transaction that first locks the execution row. A message such as `execution.advance` therefore
means only "look at this execution again"; it carries no state, and processing it twice is
harmless.

```mermaid
flowchart LR
    msg[execution.start / advance / cancel<br/>or timer / reconciler scan] --> lock[BEGIN; SELECT … FROM executions<br/>WHERE id=$1 FOR UPDATE]
    lock --> load[load node + edge rows<br/>and cached immutable definition]
    load --> adv[advance:<br/>timers → deadline → propagate/activate fixpoint<br/>→ dispatch → finalize]
    adv --> write[conditional writes + events<br/>+ outbox rows]
    write --> commit[COMMIT] --> fx[after commit: pub/sub wake-ups, metrics]
```

## How the code implements it

### One lock per execution

[`Engine.withExecution`](../../services/engine/internal/orchestration/engine.go) wraps every
state transition. It runs `LockExecution` (or `LockExecutionSkipLocked` for periodic scans) from
[`database/queries/executions.sql`](../../database/queries/executions.sql):

```sql
-- name: LockExecution :one
SELECT id, workspace_id, workflow_id, workflow_version_id, workflow_version, status, trigger_type,
       trigger_input, stop_reason, error, queue_expires_at, started_at, deadline_at, finished_at,
       event_seq, trace_parent, created_at, statement_timestamp()::timestamptz AS db_now
FROM executions
WHERE id = $1
FOR UPDATE;
```

The row lock serializes every writer of one execution — orchestrator replicas, the worker's
claim and completion (`ClaimNode`/`CompleteNode` in
[`worker_protocol.go`](../../services/engine/internal/orchestration/worker_protocol.go) use the same
helper) and the API's cancel transaction, which also starts with `SELECT … FOR UPDATE`
(`ExecutionsService.cancel` in [`executions.service.ts`](../../apps/api/src/executions/executions.service.ts)).
Different executions never contend. Because the row is locked, event sequence numbers are taken
from `executions.event_seq` in memory (`execTx.event`), which makes the per-execution event log
gap-free. The same query returns `statement_timestamp()` as `db_now`, and that single timestamp
is used for every time written in the transaction.

Side effects that must not happen for a rolled-back transaction — Redis pub/sub notifications on
`ff:execution-events` and `ff:cancel`, metric increments — are collected in an `effects` struct
and applied by `applyEffects` only after `InTx` committed.

### `start`: limits, then materialise the graph

`Engine.start` in [`advance.go`](../../services/engine/internal/orchestration/advance.go) ignores
anything that is not `QUEUED` (a duplicate start), times out executions whose
`queue_expires_at` passed, and then enforces the distributed concurrency limits inside the same
transaction:

```go
if err := t.q.AdvisoryXactLock(t.ctx, globalStartLockKey); err != nil {
    return err
}
wsLimit, err := t.q.LockWorkspaceLimits(t.ctx, t.ex.WorkspaceID)
if err != nil {
    return fmt.Errorf("lock workspace: %w", err)
}
running, err := t.q.CountRunningExecutionsInWorkspace(t.ctx, t.ex.WorkspaceID)
if err != nil {
    return err
}
if running >= int64(wsLimit) {
    return nil // stays QUEUED; the reconciler retries
}
```

The transaction-scoped advisory lock (`globalStartLockKey`) serialises _starts_ so the global
count is exact across replicas; the workspace row lock does the same per workspace. If a limit is
reached the function returns `nil`: the message is acknowledged, the execution stays `QUEUED`,
and the reconciler's `StaleQueuedExecutions` scan retries it later (see
[06 — Reconciliation](06-reconciliation.md)).

Otherwise `start` loads the immutable version through a bounded definition cache, re-validates
it with the Go validator (an invalid definition ends as `FAILED` with `invalid-definition`),
bulk-inserts node and edge rows with `COPY` (`CopyNodeExecutions`, `CopyExecutionEdges`), marks
the trigger node `SUCCEEDED` with `executions.trigger_input` as its output, sets `RUNNING`,
`started_at` and `deadline_at = now + settings.timeoutMs` (default 24 h,
`DefaultWorkflowTimeoutMs` in [`types.go`](../../services/engine/internal/workflow/types.go)), and
calls `advance` in the same transaction.

### `advance`: propagate and activate to a fixpoint

`Engine.advance` first applies due timers (covered in [02](02-durable-retries.md)) and the
workflow deadline. Then it loops until nothing changes. **Propagation** resolves the outgoing
edges of every terminal node that has not been propagated yet:

```go
selected := selectedHandles(n)
for _, edge := range g.outgoing[id] {
    if edge.State != "UNRESOLVED" {
        continue
    }
    if n.State == NodeSucceeded && selected[edge.SourceHandle] {
        edge.State = "ACTIVE"
    } else {
        edge.State = "INACTIVE"
    }
    edge.changed = true
}
n.PropagatedAt = ptrTime(now)
n.changed = true
progress = true
```

`selectedHandles` returns `{"true"}` or `{"false"}` for a succeeded condition (from
`output.result`) and every declared source handle for any other succeeded node. A node that ended
in any other terminal state (`FAILED`, `SKIPPED`, `CANCELLED`, …) makes all of its outgoing edges
`INACTIVE`. `propagated_at` records that this node's edges have been resolved, so the work is
done once.

**Activation** looks at `PENDING` nodes whose incoming edges are all resolved:

```go
if active > 0 {
    n.set(NodeReady)
    n.ReadyAt = ptrTime(now)
    if err := t.event("node.ready", id, 0, nil); err != nil {
        return err
    }
} else {
    n.set(NodeSkipped)
    n.FinishedAt = ptrTime(now)
    if err := t.event("node.skipped", id, 0, map[string]any{"state": NodeSkipped}); err != nil {
        return err
    }
}
```

This one rule gives three behaviours:

- **Skip propagation.** A skipped node is terminal, so on the next loop iteration its own
  outgoing edges become `INACTIVE` and its successors can be skipped in turn. The loop is
  bounded by `len(g.order)+1` iterations because every productive iteration resolves at least one
  node.
- **All-resolved join.** A node waits for _every_ incoming edge to be resolved, not for every
  input to succeed. A `merge` node after a condition therefore becomes `READY` as soon as the
  selected branch succeeded and the other branch was skipped; it does not deadlock. The merge
  handler (`Merge` in [`pure.go`](../../services/engine/internal/nodes/pure.go)) reports the
  succeeded inputs under `branches` (sorted by node id) and the rest under `skipped`.
- **All-inactive means skipped.** If every input is inactive, the merge itself is `SKIPPED`.

The validator guarantees one trigger, no cycles and that every node is reachable from the
trigger (`CYCLE`, `UNREACHABLE_NODE` in [`validate.go`](../../services/engine/internal/workflow/validate.go)),
so every non-trigger node has at least one incoming edge and every node is eventually resolved.

### Fail-fast

When propagation sees a node in `FAILED`, `TIMED_OUT` or `OUTCOME_UNKNOWN` and no stop reason is
set yet, it calls `setStop(t, "FAILED", …)` with error code `node-failed`. `setStop` is
write-once in code and in the database (`executions_guard_transition` raises on a changed
`stop_reason`), emits `execution.stopping` and flags a `ff:cancel` broadcast. On the same pass,
every `PENDING`, `READY`, `RETRY_WAIT` or `WAITING` node becomes `CANCELLED`. `RUNNING` nodes
are left alone: they are owned by a worker holding a lease, which learns about the stop through
`ff:cancel` or its next lease renewal (see [04](04-leases-and-fencing.md)).

### Dispatch with a parallelism limit

Ready nodes are dispatched in node-id order while the number of in-flight nodes is under the
limit:

```go
limit := g.def.MaxParallelNodes()
if e.cfg.MaxParallelNodes > 0 && limit > e.cfg.MaxParallelNodes {
    limit = e.cfg.MaxParallelNodes
}
inFlight := 0
for _, n := range g.nodes {
    if n.State == NodeRunning || (n.State == NodeReady && n.DispatchedAt != nil) {
        inFlight++
    }
}
```

The limit is the workflow's `settings.maxParallelNodes` (default 8), capped by
`ENGINE_MAX_PARALLEL_NODES_PER_EXECUTION`. "In flight" counts `RUNNING` nodes and `READY` nodes
that already have a dispatch message (`dispatched_at` set), so a ready node whose message has
not been consumed yet still occupies a slot. Dispatching means setting `dispatched_at` and
inserting a `node.dispatch` outbox row in the same transaction (see
[05](05-transactional-outbox.md)). Delay nodes never go to a worker: they become `WAITING` with
`next_attempt_at = now + durationMs`. In the demo profile a delay above `ENGINE_DEMO_MAX_DELAY`
becomes `FAILED` (`delay-too-long`) and `advance` re-runs itself once so fail-fast applies.

### Finalization

```go
if running == 0 && (allTerminal || t.ex.StopReason != nil) {
    final := StatusSucceeded
    if t.ex.StopReason != nil {
        final = *t.ex.StopReason
    }
    if err := e.finish(t, final); err != nil {
        return err
    }
}
```

An execution finishes only when no node is `RUNNING` and either every node is terminal or a stop
reason is set. The terminal status is the stop reason (`FAILED`, `CANCELLED`, `TIMED_OUT`) or
`SUCCEEDED`. `finish` is a no-op on an already terminal execution, and the
`executions_terminal_finished` check constraint ties terminal status to `finished_at`.

### Persisting in-memory hops

Within one transaction a node can pass through several states (`PENDING → READY → WAITING`).
`nodeRow.set` records the intermediate states in `hops`, and `graphState.persist` writes each hop
with `SaveNodeExecution … WHERE id = $id AND state = $expected`. Every persisted step is therefore
a legal edge of the `node_state_transition_allowed` table enforced by the
`node_executions_transition_guard` trigger. If a conditional update affects zero rows, `persist`
returns an error and the whole transaction rolls back, so the message is retried against fresh
state instead of writing over it.

## Failure scenarios

1. **Duplicate `execution.advance`.** Two orchestrator replicas receive the same message. The
   first locks the row, propagates and commits. The second blocks on the lock, then reads the
   committed rows: every terminal node already has `propagated_at`, no `PENDING` node changed,
   nothing to dispatch. It writes nothing (`execTx.save` skips the update when nothing is dirty)
   and acknowledges.
2. **Orchestrator crashes after dispatching but before `COMMIT`.** The transaction rolls back;
   no outbox row and no `dispatched_at` exist. The worker's `CompleteNode` had inserted an
   `execution.advance` outbox row, which is still unacknowledged in the stream and is redelivered
   via `XAUTOCLAIM`; failing that, the reconciler finds the terminal-but-unpropagated node.
3. **Condition skips one branch of a diamond.** `check → big → big_more → join` and
   `check → small → join`. `big` is skipped, which skips `big_more` on the next iteration; `join`
   sees one `ACTIVE` and one `INACTIVE` edge and becomes `READY`.
4. **Fail-fast with a parallel sibling running.** Branch A fails, branch B is `RUNNING`. The stop
   reason is set and pending nodes are cancelled, but finalization waits because `running > 0`.
   When B's worker completes (or is cancelled, or its lease is recovered), the resulting
   `execution.advance` finds `running == 0` and finalizes as `FAILED`.
5. **Workspace at its limit.** `start` returns without changes. The reconciler re-runs `start`
   for `QUEUED` executions older than `ENGINE_REDISPATCH_AFTER`; if the queue wait passes first,
   the timer loop moves the execution to `TIMED_OUT` (`queue-timeout`).

## What is and is not guaranteed

Guaranteed by the code above: one terminal status per execution; no node becomes `READY` after a
stop reason is set; every persisted transition is legal (trigger-enforced); the event log has no
gaps; limits on running executions are exact across replicas.

Not guaranteed: dispatch order between executions, or fairness across workspaces (the stale-queue
scan is oldest-first, but message delivery order is Redis's); progress while no orchestrator is
running (state is safe, but nothing advances — the `orchestrator-stopped-mid-execution`
resilience scenario asserts exactly this); and starts are serialized through one advisory lock,
which bounds start throughput (listed under "Known limitations" in
[`engine-notes.md`](../verification/engine-notes.md)).

## Trade-offs and alternatives

- **Recompute vs. event-sourced counters.** Each `advance` reads all node and edge rows of the
  execution (O(V+E), with V ≤ 100 and E ≤ 200 by default). Keeping per-node "remaining inputs"
  counters would be cheaper per message but turns every duplicate message into a double
  decrement. Recomputing from rows makes duplicates free.
- **Row lock vs. optimistic concurrency.** `SERIALIZABLE` with retries would also work, but the
  execution-level lock makes "read graph, decide, write" trivially correct and keeps the
  transition code free of retry reasoning. The cost is serialization _within_ one execution,
  which is bounded by its parallelism anyway.
- **Edges as rows.** Storing edge state explicitly (instead of deriving it from node states each
  time) is what makes skip propagation and the all-resolved join a local rule.

## How it is tested

- Integration (real PostgreSQL and Redis via Testcontainers,
  [`internal/itest`](../../services/engine/internal/itest)): `TestSequentialWorkflow`,
  `TestParallelBranchesOverlapAndMerge` (measures that branch attempts overlap and checks merge
  order), `TestConditionSkipsBranchAndMergeDoesNotDeadlock` (including the all-inactive merge),
  `TestRetriesExhaustedAndPermanentErrors` (fail-fast cancels the downstream `log` node),
  `TestTerminalStateStability` (20 concurrent `Advance`/`Cancel`/`Start` calls on a finished
  execution leave `event_seq` unchanged; direct SQL rewrites are rejected by the triggers),
  `TestManyWorkersAndOrchestrators` (3 orchestrators, 4 workers, 40 executions, each node
  attempted exactly once, gap-free event logs via `assertEventLog`) and
  `TestWorkspaceConcurrencyLimit`.
- End-to-end: [`02-execution-semantics.spec.ts`](../../tests/e2e/specs/02-execution-semantics.spec.ts)
  (condition skip without deadlock, concurrent branches, permanent failure, cancellation in the UI).
- Resilience: `orchestrator-stopped-mid-execution` in
  [`tests/resilience/run.mjs`](../../tests/resilience/run.mjs).
