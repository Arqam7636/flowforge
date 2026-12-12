# 05 — The transactional outbox: never losing an execution request

> "Commit to PostgreSQL, then publish to Redis" loses work whenever the process dies between the
> two steps. FlowForge writes the message _into_ PostgreSQL in the same transaction as the state
> change, and a relay moves it to Redis afterwards.

Normative spec: [`execution-semantics.md` §1, §6](../architecture/execution-semantics.md).
Decision: [ADR-0004 transactional outbox and reconciliation](../adr/0004-transactional-outbox-and-reconciliation.md).

## The problem

Every state change that needs asynchronous follow-up — "start this execution", "dispatch this
node", "re-evaluate this graph", "cancel" — involves two systems: PostgreSQL (truth) and Redis
Streams (transport). There is no transaction spanning both. The two naive orders both fail:

- **Commit, then `XADD`.** The API returns `202 {executionId}` and crashes before publishing:
  the execution sits `QUEUED` and nobody is told.
- **`XADD`, then commit.** The orchestrator receives `execution.start` for a row that was rolled
  back, or not yet committed.

## The design

```mermaid
sequenceDiagram
    participant A as API / orchestrator / worker
    participant P as PostgreSQL
    participant R as Relay (in every orchestrator)
    participant S as Redis Streams
    A->>P: BEGIN; state change; INSERT outbox_events; COMMIT
    P-->>R: NOTIFY flowforge_outbox (delivered on commit)
    R->>P: claim batch (UPDATE … FOR UPDATE SKIP LOCKED, claimed_until)
    R->>S: XADD ff:orchestrator / ff:tasks (one pipeline)
    R->>P: mark published_at (only rows this relay claimed)
    Note over R,S: crash between XADD and mark → claim expires → republish (duplicate)
```

1. Producers insert an `outbox_events` row in the transaction that makes the state change.
   If the transaction rolls back, the message never existed; if it commits, the message will be
   published eventually.
2. A relay in each orchestrator process claims unpublished rows, publishes them, and marks them.
3. Publication is at-least-once. Duplicates are expected; every consumer is idempotent
   ([03](03-exactly-once-is-a-myth.md)).
4. The relay is woken by `LISTEN/NOTIFY` and falls back to polling.

## How the code implements it

### Producers

The API creates executions in `insertQueuedExecution`
([`execution-writer.ts`](../../apps/api/src/executions/execution-writer.ts)), called inside the
request's transaction. After inserting the `executions` row and event `seq = 1` it writes:

```ts
const payload: Record<string, unknown> = { v: 1, type: 'execution.start', executionId: id };
if (traceparent) payload.traceparent = traceparent;
await tx.execute(sql`
  INSERT INTO outbox_events (topic, execution_id, payload)
  VALUES ('execution.start', ${id}, ${JSON.stringify(payload)}::jsonb)`);
```

Its doc comment states the point: nothing in that function talks to Redis. The cancel path
(`ExecutionsService.cancel`) inserts an `execution.cancel` row the same way. On the engine side,
`execTx.outbox` → `insertOutbox` in
[`engine.go`](../../services/engine/internal/orchestration/engine.go) is used by `advance`
(`node.dispatch`), `CompleteNode` (`execution.advance`) and the reconciler's `redispatch`; the
scheduler's `CreateExecution` uses the same helper inside its firing transaction.

The table ([`00003_execution_engine.sql`](../../database/migrations/00003_execution_engine.sql))
restricts `topic` to the four message types and `payload` to 4 KiB; messages carry identifiers
and a `traceparent` only, never inputs, outputs or credentials. A partial index
`outbox_events_pending_idx (available_at, id) WHERE published_at IS NULL` keeps the relay's scan
proportional to the backlog, not to history.

### Wake-up

```sql
CREATE FUNCTION outbox_events_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('flowforge_outbox', '');
    RETURN NULL;
END;
$$;
-- +goose StatementEnd
CREATE TRIGGER outbox_events_after_insert AFTER INSERT ON outbox_events
    FOR EACH STATEMENT EXECUTE FUNCTION outbox_events_notify();
```

The trigger is `FOR EACH STATEMENT`, and PostgreSQL delivers notifications only when the inserting
transaction commits, so the relay never sees uncommitted rows. `Relay.listen` in
[`relay.go`](../../services/engine/internal/relay/relay.go) holds a dedicated connection
(`pgx.Connect`, outside the pool), runs `LISTEN flowforge_outbox`, and turns each notification
into a non-blocking send on a one-slot `wake` channel, so a burst of commits coalesces into one
wake-up. If the connection drops, it reconnects after a second. `Relay.Run` also wakes on a timer:
`ENGINE_OUTBOX_POLL_INTERVAL` (default 1 s) normally, immediately again if the last batch was
full, and with exponential backoff (`min(5s, 100ms × 2^failures)`, so 200 ms, 400 ms, … 5 s) when
`PublishBatch` returns an error — that is, when claiming or marking in PostgreSQL fails.

### Claim, publish, mark

The claim is a single statement with its own short transaction
([`outbox_scheduler_maintenance.sql`](../../database/queries/outbox_scheduler_maintenance.sql)):

```sql
UPDATE outbox_events o
SET claimed_by = sqlc.arg(relay_id),
    claimed_until = statement_timestamp() + make_interval(secs => sqlc.arg(claim_seconds)::double precision),
    publish_attempts = o.publish_attempts + 1
WHERE o.id IN (
    SELECT c.id FROM outbox_events c
    WHERE c.published_at IS NULL AND c.available_at <= statement_timestamp()
      AND (c.claimed_until IS NULL OR c.claimed_until < statement_timestamp())
    ORDER BY c.id
    LIMIT sqlc.arg(batch_size)
    FOR UPDATE SKIP LOCKED
)
RETURNING o.id, o.topic, o.execution_id, o.payload, o.publish_attempts;
```

`FOR UPDATE SKIP LOCKED` lets several orchestrator replicas run relays without blocking each
other, and `claimed_until` (now + `ENGINE_OUTBOX_CLAIM_TIMEOUT`, default 30 s) keeps a claimed row
invisible to other relays after the claim transaction committed. No transaction is held open
while talking to Redis. `Relay.PublishBatch` then adds `outboxId` to each payload, publishes the
batch with one pipelined `XADD` per entry (`queue.Client.Publish`), and marks:

```go
if r.opts.CrashAfterPublishForTest && len(published) > 0 {
    r.log.Error("FAULT INJECTION: exiting after XADD, before marking outbox rows published")
    os.Exit(3)
}
wctx := context.WithoutCancel(ctx)
if len(published) > 0 {
    if err := q.MarkOutboxPublished(wctx, dbq.MarkOutboxPublishedParams{Ids: published, RelayID: &r.opts.ID}); err != nil {
        // The claim will expire and the rows will be republished (duplicates are harmless).
        return len(rows), fmt.Errorf("mark published: %w", err)
    }
    r.metrics.OutboxPublished.Add(float64(len(published)))
}
```

`MarkOutboxPublished` and `MarkOutboxFailed` are both conditional on `claimed_by = relay_id`.
Entries that Redis rejected are released with `available_at = now + 1s` and `last_error`; rows
with an unknown topic or unparsable payload (a programming error) are parked 24 hours for
inspection. The `CrashAfterPublishForTest` branch is the fault-injection point used to prove the
crash case below; it can only be enabled through `ENGINE_FAULT_INJECTION`, which configuration
refuses in `production` and `demo`.

### Ordering and routing

`queue.StreamFor` maps `node.dispatch` to `ff:tasks` and the three execution messages to
`ff:orchestrator`. Within a batch rows are published in `id` order, but nothing downstream
depends on ordering: every consumer re-reads durable state under the execution lock, so an
`execution.advance` that overtakes another is harmless.

### Retention

The orchestrator's retention job deletes published rows older than `ENGINE_OUTBOX_RETENTION`
(default 24 h) in bounded batches (`DeletePublishedOutbox`, `Maintenance.RunRetention` in
[`maintenance.go`](../../services/engine/internal/maintenance/maintenance.go)). Unpublished rows
are never deleted.

## Failure scenarios

1. **API crashes right after commit.** The row exists. `NOTIFY` was delivered to whichever relay
   was listening; if none was, the next poll finds it. If the outbox row were somehow lost, the
   reconciler would still start the execution from its `QUEUED` status
   (`TestQueuedExecutionStartsWithoutStartMessage` deletes the outbox row to prove it; see
   [06](06-reconciliation.md)).
2. **Relay crashes after `XADD`, before marking.** The rows stay claimed until `claimed_until`
   passes, then any relay claims and publishes them again, incrementing `publish_attempts`. The
   orchestrator receives `execution.start` twice; the second `start` finds the execution
   `RUNNING` and acknowledges. Result: one `execution.started` event, one set of node rows.
3. **Redis unavailable.** `ClaimOutboxBatch` still succeeds; `Publish` fails; the rows are
   released with `available_at = now + 1s` and `last_error`, and
   `flowforge_outbox_publish_failures_total` increases. `PublishBatch` does not return an error in
   this case, so the relay keeps its normal poll interval rather than the exponential backoff, and
   retries the rows about once per second. Producers are unaffected:
   the API keeps accepting executions because creation only writes PostgreSQL. The backlog is
   visible as `flowforge_outbox_backlog` and `flowforge_outbox_oldest_unpublished_age_seconds`, and
   the `FlowForgeOutboxBacklogGrowing` alert fires when the oldest row is older than 60 s for 5 min
   ([`alerts.yml`](../../infrastructure/prometheus/alerts.yml)). When Redis returns, the backlog
   drains.
4. **Relay is slow and its claim expires mid-publish.** Another relay may publish the same rows.
   The first relay's `MarkOutboxPublished … AND claimed_by = relay_id` then matches only rows it
   still owns. Worst case: duplicates, never loss.
5. **PostgreSQL unavailable.** Nothing can be committed, so nothing needs publishing. Claims fail;
   the relay backs off and resumes when the database returns.

## Guarantees and limits

- Every committed state change that requires follow-up eventually produces at least one stream
  entry, as long as some orchestrator runs and Redis is reachable.
- A rolled-back state change never produces a message.
- Duplicates are possible and expected (crash after publish, claim expiry).
- Latency is one commit plus one notification in the common case; up to one poll interval when
  `LISTEN` is disconnected.
- The outbox is not the last line of defense: messages can still be lost _after_ publication
  (Redis data loss, a deleted stream). That is the reconciler's job ([06](06-reconciliation.md)).

## Trade-offs and alternatives

- **Change data capture (Debezium/logical decoding)** would remove the relay's polling but adds
  infrastructure that a single-host deployment would have to operate.
- **Publishing directly and reconciling only** would work for correctness — the reconciler can
  rebuild everything from state — but every lost message would cost `ENGINE_REDISPATCH_AFTER`
  seconds of latency. The outbox makes the normal path fast and the reconciler rare.
- **Write amplification.** Each transition that needs follow-up writes one extra row and later
  updates and deletes it. Rows are at most 4 KiB, and published rows are deleted after a day.

## How it is tested

- Integration ([`reliability_test.go`](../../services/engine/internal/itest/reliability_test.go)):
  `TestOutboxRepublishAfterCrashIsHarmless` claims a batch as a "crashed" relay, `XADD`s it
  without marking, waits for the claim timeout, starts a real orchestrator and asserts one
  `execution.started` event, four node rows and `publish_attempts >= 2`;
  `TestQueuedExecutionStartsWithoutStartMessage`; `TestManyWorkersAndOrchestrators` runs three
  relays concurrently.
- Resilience ([`run.mjs`](../../tests/resilience/run.mjs)): `relay-crash-after-publish` enables
  `relay.crash_after_publish_before_mark`, so the orchestrator process exits after `XADD`; the
  scenario asserts one `execution.started` and one `node.succeeded` event. `redis-outage` stops
  Redis for 10 s with five executions in flight and expects all to succeed.
