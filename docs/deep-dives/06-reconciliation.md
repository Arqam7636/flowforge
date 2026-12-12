# 06 — Reconciliation: recovering lost messages and crashed processes

> The outbox guarantees a message is _published_. Nothing guarantees it is _consumed_: Redis can
> lose data, a stream can be deleted, a consumer can crash holding a message. The reconciler
> repairs all of this from PostgreSQL state alone, without trusting anything in Redis.

Normative spec: [`execution-semantics.md` §7.4](../architecture/execution-semantics.md).
Decision: [ADR-0004](../adr/0004-transactional-outbox-and-reconciliation.md).

## The problem

Redis is configured for durability in production (`--appendonly yes --appendfsync everysec`,
`noeviction` in [`compose.production.yaml`](../../compose.production.yaml)), but "everysec" can
lose up to a second of writes on a crash, an operator can `FLUSHDB`, and `scripts/restore.sh`
flushes Redis on purpose after restoring PostgreSQL. Separately, a process that read a message and
then died leaves the entry pending in the consumer group forever unless someone claims it. A
design that only retries _messages_ cannot recover a message that no longer exists.

## The design: two independent recovery layers

| Layer        | Recovers                                                                 | Mechanism                                                                    | Trust in Redis            |
| ------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ------------------------- |
| Stream level | entries delivered to a consumer that crashed or stalled                  | `XAUTOCLAIM` after `ENGINE_CLAIM_IDLE`, delivery budget, dead letters        | uses Redis's pending list |
| State level  | anything else: lost, deleted or never-consumed messages; crashed workers | periodic scans of durable state; re-run the operation or re-emit the message | none                      |

The state-level reconciler asks, for each kind of non-terminal row, "has this been waiting longer
than it legitimately should?" and, if so, does the next step again. Because every operation is
idempotent ([03](03-exactly-once-is-a-myth.md)), doing a step twice is safe; the reconciler only has
to avoid doing it _too often_.

## How the code implements it

### The scans

`Engine.Reconcile` in [`reconcile.go`](../../services/engine/internal/orchestration/reconcile.go)
runs every `ENGINE_RECONCILE_INTERVAL` (default 5 s) in each orchestrator. Each scan is a bounded
(`LIMIT` 100, `BatchSize` in [`app.go`](../../services/engine/internal/app/app.go)), index-backed
query from [`executions.sql`](../../database/queries/executions.sql), followed by one
`LockExecutionSkipLocked` transaction per candidate so replicas partition the work:

| Condition (scan)                                                                                            | Action                                                        | Recorded as                                                                        |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `QUEUED` older than `ENGINE_REDISPATCH_AFTER` (10 s), oldest first (`StaleQueuedExecutions`)                | run `start` directly (no message needed)                      | the normal `execution.started` event                                               |
| `RUNNING` node with `lease_expires_at < now` (`ExpiredLeaseExecutions`)                                     | lease recovery ([04](04-leases-and-fencing.md))               | `recovery.lease_expired`, `flowforge_lease_recoveries_total{outcome}`              |
| `READY` node with `dispatched_at` older than `ENGINE_REDISPATCH_AFTER` (`StaleReadyExecutions`)             | insert a new `node.dispatch` outbox row, bump `dispatched_at` | `recovery.redispatched`, `flowforge_reconciler_actions_total{action="redispatch"}` |
| terminal node with `propagated_at IS NULL`, row untouched for 2 s (`UnpropagatedExecutions`)                | run `advance` directly                                        | normal node/execution events                                                       |
| `RUNNING`/`CANCELLING` with `last_progress_at` older than `ENGINE_STALL_AFTER` (30 s) (`StalledExecutions`) | run `advance` directly and touch `last_progress_at`           | normal events                                                                      |

The last two scans are merged and de-duplicated:

```go
unprop, err := q.UnpropagatedExecutions(ctx, dbq.UnpropagatedExecutionsParams{AgeSeconds: 2, MaxRows: e.cfg.BatchSize})
if err != nil {
    return err
}
stalled, err := q.StalledExecutions(ctx, dbq.StalledExecutionsParams{AgeSeconds: e.cfg.StallAfter.Seconds(), MaxRows: e.cfg.BatchSize})
if err != nil {
    return err
}
for _, id := range unique(unprop, stalled) {
    e.report("advance_stalled", e.advanceExecution(ctx, id, true, true), id)
}
```

The 2-second age for unpropagated nodes is a literal in this call, not a configuration
variable. It gives the normal `execution.advance` message time to arrive before the reconciler
duplicates its work.

### Bounding the redispatch

```sql
-- name: StaleReadyExecutions :many
SELECT DISTINCT execution_id FROM node_executions
WHERE state = 'READY' AND dispatched_at IS NOT NULL
  AND dispatched_at < statement_timestamp() - make_interval(secs => sqlc.arg(age_seconds)::double precision)
LIMIT sqlc.arg(max_rows);
```

`Engine.redispatch` only acts on `RUNNING` executions without a stop reason, re-checks the age
under the lock, and moves `dispatched_at` forward when it emits:

```go
for _, nid := range g.order {
    n := g.nodes[nid]
    if n.State != NodeReady || n.DispatchedAt == nil || n.DispatchedAt.After(cutoff) {
        continue
    }
    n.DispatchedAt = ptrTime(t.now)
    n.changed = true
    nodeExecID := n.ID
    if err := t.outbox("node.dispatch", &nodeExecID, int(n.Attempt)+1); err != nil {
        return err
    }
    if err := t.event("recovery.redispatched", nid, n.Attempt+1, map[string]any{"reason": "dispatch message not consumed within redispatch window"}); err != nil {
        return err
    }
```

So a node is re-dispatched at most once per `ENGINE_REDISPATCH_AFTER` window, however many
replicas run the reconciler. Redispatch never changes `attempt`; the claim's
`attempt < max_attempts` bound still holds, and if the original message _was_ only slow, the
second copy is acknowledged as obsolete. Stalled executions are rate-limited differently:
`advanceExecution(…, touch=true)` writes `last_progress_at = now` even when nothing changed
(`execTx.save`), so an execution waiting on a long-running node is re-examined once per
`ENGINE_STALL_AFTER`, not on every reconcile tick.

### Stream-level recovery: `XAUTOCLAIM`

Both consumers (`Engine.RunConsumer` in
[`consumer.go`](../../services/engine/internal/orchestration/consumer.go) and `Worker.Run` in
[`worker.go`](../../services/engine/internal/execution/worker.go)) call `XAUTOCLAIM` every
`ENGINE_CLAIM_IDLE / 2` before a normal `XREADGROUP`, taking over entries idle for longer than
`ENGINE_CLAIM_IDLE` (default 1 min). `queue.Client.AutoClaim` in
[`streams.go`](../../services/engine/internal/queue/streams.go) also fetches each entry's real
delivery count:

```go
out := make([]Delivery, 0, len(msgs))
for _, m := range msgs {
    d := Delivery{ID: m.ID, Payload: payloadOf(m), DeliveryCount: 1}
    pend, perr := c.R.XPendingExt(ctx, &redis.XPendingExtArgs{Stream: stream, Group: group, Start: m.ID, End: m.ID, Count: 1}).Result()
    if perr == nil && len(pend) == 1 {
        d.DeliveryCount = pend[0].RetryCount
    }
    out = append(out, d)
}
return out, nil
```

Claiming a stream entry never bypasses the database: the handler must still win the durable claim
(`ClaimNode`) or find work to do in `advance`.

### Dead letters

Messages are untrusted input. The orchestrator consumer's `handleDelivery`:

```go
m, err := queue.ParseMessage(d.Payload, workflow.ValidateQueueMessage)
if err != nil || m.Type == queue.TypeNodeDispatch {
    e.metrics.DeadLetters.WithLabelValues(queue.StreamOrchestrator, "invalid-message").Inc()
    _ = e.DeadLetter(ctx, queue.StreamOrchestrator, queue.GroupOrchestrator, d, "invalid-message")
    ack()
    return
}
if d.DeliveryCount > maxDeliveries {
    e.metrics.DeadLetters.WithLabelValues(queue.StreamOrchestrator, "delivery-budget-exceeded").Inc()
    _ = e.DeadLetter(ctx, queue.StreamOrchestrator, queue.GroupOrchestrator, d, "delivery-budget-exceeded")
    ack()
    return
}
```

The worker does the same with reasons `invalid-message`, `wrong-message-type` and
`delivery-budget-exceeded` (`Worker.handle`). `ENGINE_MAX_DELIVERIES` defaults to 10. Dead
letters go to `queue_dead_letters` (payload truncated to 8 KiB, unique per stream, group and
message id) and are acknowledged, so a poison message cannot block a consumer. A message whose
_handling_ fails (for example, the database is down) is **not** acknowledged and stays pending
for redelivery — that is the difference between "this message is bad" and "the system is
temporarily unwell". Dead letters increment `flowforge_dead_letters_total{stream,reason}` and
raise the `FlowForgeDeadLetters` alert
([`alerts.yml`](../../infrastructure/prometheus/alerts.yml)). Retention removes them after
`ENGINE_DEAD_LETTER_RETENTION_DAYS` (30).

### Consumer groups and `NOGROUP`

```go
// EnsureGroup creates the consumer group (and stream) if needed. Starting at "0" means entries
// published before the group existed are still delivered.
func (c *Client) EnsureGroup(ctx context.Context, stream, group string) error {
    err := c.R.XGroupCreateMkStream(ctx, stream, group, "0").Err()
    if err != nil && !strings.HasPrefix(err.Error(), "BUSYGROUP") {
        return err
    }
    return nil
}
```

`EnsureGroup` is called once, when a consumer starts (`RunConsumer`, `Worker.Run`). There is no
`NOGROUP` handling anywhere in the engine. By reading the code, the consequence of deleting a
stream _while a process is running_ is: the relay's next `XADD` recreates the stream without a
consumer group; that process's `XREADGROUP`/`XAUTOCLAIM` calls fail; the errors are logged
(`read failed` in the worker, `orchestrator stream read failed` in the orchestrator) and retried
every second, indefinitely, until the process restarts and `EnsureGroup` recreates the group
from id `0` — which then delivers every entry added in the meantime. Durable state is unaffected,
and the orchestrator side keeps progressing slowly without its stream because the reconciler
calls `start` and `advance` directly. No test deletes a stream under a _running_ consumer; the
resilience scenario below restarts the worker after the deletion.

## Walkthrough: the `redis-message-loss` scenario

[`tests/resilience/run.mjs`](../../tests/resilience/run.mjs) runs against the real compose stack:

```js
log(`deleting ff:tasks stream (XLEN=${redis('XLEN ff:tasks')}) while work is pending`);
redis('DEL ff:tasks');
dc('up -d --wait worker');
const results = await Promise.all(ids.map((id) => c.waitTerminal(id, 120_000)));
const statuses = results.map((r) => r.status);
assert(
  statuses.every((s) => s === 'SUCCEEDED'),
  `reconciler must recover lost messages: ${statuses}`,
);
const recovered = Number(
  sql(
    `SELECT count(*) FROM execution_events WHERE type = 'recovery.redispatched' AND execution_id = ANY(ARRAY['${ids.join("','")}']::uuid[])`,
  ),
);
assert(recovered > 0, 'recovery must be recorded as recovery.redispatched events');
```

Before this excerpt the scenario stopped the worker container and started five executions, then
waited until `XLEN ff:tasks > 0`. Step by step:

1. The orchestrator started all five executions; each committed a `READY` node with
   `dispatched_at` set and a `node.dispatch` outbox row. The relay published them to `ff:tasks`.
2. `DEL ff:tasks` destroys the entries _and_ the `workers` group. PostgreSQL still says
   "five READY nodes, dispatched at T".
3. The worker container starts; `Worker.Run` → `EnsureGroup` creates stream and group from `0`.
   There is nothing to read.
4. At `T + ENGINE_REDISPATCH_AFTER` (10 s by default), the next reconcile tick's
   `StaleReadyExecutions` returns the five executions. For each, `redispatch` writes a new outbox
   row and a `recovery.redispatched` event and bumps `dispatched_at`.
5. The relay publishes; the worker claims and completes; `execution.advance` messages flow on
   the untouched `ff:orchestrator` stream; all five executions succeed.
6. The scenario asserts every status is `SUCCEEDED` and that `recovery.redispatched` events exist
   in `execution_events` for those executions. The recorded run in
   [`resilience-2026-12-12.json`](../verification/evidence/resilience-2026-12-12.json) reports the
   scenario as passed with `recoveryEvents: 5`.

The Go integration test `TestRedisMessageLossRecovered` is harsher: it runs `FLUSHALL` while an
orchestrator is running, which also removes `ff:orchestrator` and its group. Per the analysis
above, the running orchestrator's consumer cannot read after that, so the execution completes
through the reconciler's direct `advance` path (the test's orchestrator runs `Reconcile` every
300 ms). The test asserts `SUCCEEDED` and at least one `recovery.redispatched` event.

## Failure scenarios

1. **Orchestrator down for minutes.** Workers finish their current nodes and write
   `execution.advance` rows; nothing publishes them. On restart the relay drains the outbox and
   the stall/unpropagated scans catch anything else (`orchestrator-stopped-mid-execution`).
2. **Worker crashes holding five unacknowledged entries.** Lease recovery resolves the nodes
   (state level) and `XAUTOCLAIM` hands the stale entries to another worker after a minute (stream
   level); the duplicates are acknowledged as obsolete.
3. **Redis restored from an old snapshot.** Old entries reappear. Every consumer re-checks state,
   so they are acknowledged as obsolete; missing entries are re-created by the scans.
4. **Sustained per-workspace backpressure** (by reading the code). A worker that hits
   `ENGINE_WORKSPACE_MAX_RUNNING_NODES` leaves the entry pending. The node stays `READY`, so the
   reconciler adds a fresh `node.dispatch` every `ENGINE_REDISPATCH_AFTER`. The extra entries are
   harmless once the node runs, but they lengthen `ff:tasks` and, if backpressure persists, entries
   can exceed `ENGINE_MAX_DELIVERIES` and be dead-lettered with `delivery-budget-exceeded`.

## Guarantees and limits

- Any non-terminal execution with a running orchestrator eventually makes progress, whatever
  happened to Redis, bounded by the scan intervals (10 s redispatch, 2 s unpropagated, 30 s stall,
  plus the lease for running nodes).
- Recovery is visible: `recovery.*` events in the execution timeline, metrics, and log lines
  `reconciler action failed` when a recovery transaction errors.
- Recovery adds latency, not correctness risk. It is not a substitute for a healthy transport: the
  scans are bounded to 100 candidates per kind per tick per replica.
- Consumer groups are not recreated automatically while a process runs (see above).

## Trade-offs and alternatives

- **State scans vs. message bookkeeping.** Tracking "message sent, not yet acknowledged" in
  PostgreSQL would duplicate Redis's pending list and still miss Redis data loss. Scanning for
  _work that should have happened_ covers every cause with one mechanism.
- **Timing constants.** Shorter windows recover faster but create more duplicate messages under
  normal load; `ENGINE_REDISPATCH_AFTER` must stay comfortably above normal dispatch-to-claim
  latency.
- **Direct `start`/`advance` vs. emitting messages.** The reconciler executes `start` and
  `advance` itself instead of emitting `execution.*` messages, so orchestration recovery does not
  depend on the very transport that may be broken. Dispatch must go through a message because the
  work happens in a worker.

## How it is tested

- Integration ([`reliability_test.go`](../../services/engine/internal/itest/reliability_test.go)):
  `TestRedisMessageLossRecovered`, `TestQueuedExecutionStartsWithoutStartMessage`,
  `TestPoisonMessagesAreDeadLettered` (an invalid JSON entry on `ff:tasks` and a schema-invalid
  `execution.start` on `ff:orchestrator` produce two `queue_dead_letters` rows and zero pending
  entries), `TestStaleWorkerIsFencedOut` (lease recovery and its event), and
  `TestManyWorkersAndOrchestrators` (three reconcilers in parallel, each node attempted once).
- Resilience ([`run.mjs`](../../tests/resilience/run.mjs)): `redis-message-loss`, `redis-outage`,
  `orchestrator-stopped-mid-execution`, `worker-killed-mid-node`, `postgres-outage`.
