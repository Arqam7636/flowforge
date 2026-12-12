# 03 — "Exactly once" is a myth: what FlowForge guarantees instead

> FlowForge makes its _own state transitions_ effectively-once. It does not claim, and cannot
> deliver, exactly-once _external side effects_. This article explains why, and what the code
> does at each boundary instead.

Normative spec: [`execution-semantics.md` §1, §8.3](../architecture/execution-semantics.md).
Decision: [ADR-0006 at-least-once delivery](../adr/0006-at-least-once-delivery.md).

## The problem

A worker calls `POST https://payments.example/charges`. Three things must happen: the request
reaches the payment API, the API charges the card, and FlowForge durably records "node
succeeded". The last step happens in PostgreSQL, the second in somebody else's database. No
protocol can make those two commits atomic without the remote side's cooperation. There is always
a window in which the side effect has happened and the record has not:

```mermaid
sequenceDiagram
    participant W as Worker
    participant X as External API
    participant P as PostgreSQL
    W->>P: claim (READY → RUNNING, fencing_token+1, lease)
    W->>X: POST /charges
    X-->>X: charge card (committed)
    Note over W: worker is SIGKILLed here,<br/>or the response is lost,<br/>or the node timeout fires
    X--xW: 201 Created (never recorded)
    Note over P: node still RUNNING; the lease expires
```

After the crash, the system can either run the node again (risking a second charge) or not run
it again (risking no charge at all, if the request never arrived). Waiting longer does not help;
the information needed to decide is in the remote system. Any platform that runs user-defined
HTTP calls and says "exactly once" is either assuming idempotent receivers or hiding this case.

## What FlowForge does instead

The guarantee is split by boundary.

| Boundary                                | Guarantee                            | Mechanism                                                                                                 |
| --------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| Messages (Redis Streams)                | at least once                        | outbox + redelivery + reconciler ([05](05-transactional-outbox.md), [06](06-reconciliation.md))           |
| Internal state transitions              | effectively once                     | consumers re-check durable state under the execution lock; fenced writes ([04](04-leases-and-fencing.md)) |
| Inbound requests that create executions | at most one execution per key        | API `Idempotency-Key`; webhook delivery keys                                                              |
| Idempotent outbound operations          | at least once                        | retries and lease recovery repeat them                                                                    |
| Non-idempotent outbound operations      | at most once, then `OUTCOME_UNKNOWN` | ambiguity detection, no automatic repeat                                                                  |

### 1. Effectively-once state on top of at-least-once messages

Every consumer turns a message into "re-evaluate durable state". A duplicate `node.dispatch` hits
`ClaimNodeExecution` in [`executions.sql`](../../database/queries/executions.sql), which is
conditional on `state = 'READY' AND attempt < max_attempts`; the second copy matches zero rows and
`Worker.handle` acknowledges it without running anything (`ClaimObsolete`). A duplicate
`execution.start` finds a non-`QUEUED` execution; a duplicate `execution.advance` finds nothing
new to propagate. Completion writes are fenced by `fencing_token`, so a late result from a worker
that lost its lease cannot overwrite the result of the attempt that replaced it.

### 2. Idempotent entry points

Manual runs and re-runs accept an `Idempotency-Key` header. `ExecutionsService.withIdempotency`
in [`executions.service.ts`](../../apps/api/src/executions/executions.service.ts) serialises requests
with the same key with a transaction-scoped advisory lock and replays the stored response:

```ts
await tx.execute(
  sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${workspaceId}|${scope}|${key}`}, 0))`,
);
const existing = (
  await tx.execute(sql`SELECT request_fingerprint, response_body FROM idempotency_records
    WHERE workspace_id = ${workspaceId} AND scope = ${scope} AND idempotency_key = ${key} AND expires_at > now()`)
).rows[0] as { request_fingerprint: string; response_body: T } | undefined;
if (existing) {
  if (existing.request_fingerprint !== fingerprint) {
    throw problems.conflict(
      'idempotency-key-reuse',
      'This Idempotency-Key was already used with a different request.',
    );
  }
  return { value: existing.response_body, replayed: true };
```

The execution insert, its first event, its `execution.start` outbox row and the idempotency
record are written in that one transaction, so a client that retries after a timeout gets the
same execution id back, never a second execution. Records live 24 hours
(`IDEMPOTENCY_TTL_SECONDS`) and are scoped per workspace and operation
(`execution.create:<workflowId>`). Webhook ingress does the same with
`webhook_deliveries (endpoint_id, delivery_key)` as the unique key — the sender's
`Idempotency-Key` header when present, otherwise the verified signature — inserted with
`ON CONFLICT DO NOTHING` in the transaction that creates the execution
(`webhook-ingress.controller.ts`). The scheduler gets the same property from the
`scheduled_occurrences (schedule_id, fire_at)` key (`fireOne` in
[`scheduler.go`](../../services/engine/internal/scheduler/scheduler.go)).

### 3. Classifying ambiguity at the moment of failure

The HTTP node records whether the request bytes were written
(`httptrace.ClientTrace{WroteRequest: …}` in [`http.go`](../../services/engine/internal/nodes/http.go)).
`classifyTransportError` uses it. For a node timeout:

```go
f := fail(Retryable, "timeout", "the request exceeded the node timeout")
f.Timeout = true
if written {
    f.Class = Ambiguous
    f.Message = "the request was sent but no response arrived before the node timeout"
}
return f
```

and for other transport errors:

```go
var netErr net.Error
if errors.As(err, &netErr) && netErr.Timeout() && written {
    return fail(Ambiguous, "response-timeout", "the request was sent but the response timed out")
}
if written {
    return fail(Ambiguous, "connection-lost", "the connection failed after the request was sent")
}
return fail(Retryable, "connection-failed", "could not connect to the destination")
```

"Could not connect" is safe to retry for any method: the server never saw the request.
"Connection lost after sending" is not. The email node applies the same idea to SMTP phases
(`Email.send` in [`email.go`](../../services/engine/internal/nodes/email.go)): failures during
connect, `AUTH`, `MAIL FROM`, `RCPT TO` or before `DATA` returns are retryable or permanent, but an
error while writing or closing the message body (`phaseData`) is `ambiguous` with code
`delivery-unknown`, because the server may already have accepted it.

### 4. Idempotency decides what happens to ambiguity

```go
func IsIdempotent(n *Node) bool {
    switch n.Type {
    case "email_notification":
        return false
    case "http_request":
        if v, ok := n.Config["idempotent"].(bool); ok {
            return v
        }
        switch n.Config["method"] {
        case "POST", "PATCH":
            return false
        }
        return true
    }
    return true
```

A `GET`, `PUT` or `DELETE` is treated as idempotent by default; `POST` and `PATCH` are not unless
the workflow author sets `idempotent: true` on the node (asserting that the receiver deduplicates).
Email is never idempotent. Pure nodes (transform, condition, merge, log) are. The worker's
outcome mapping then branches on it (`Worker.outcome` in
[`worker.go`](../../services/engine/internal/execution/worker.go)):

```go
case nodes.Ambiguous:
    if idempotent {
        return retryOrFinal("ambiguous")
    }
    nodeErr.Message += " — the side effect may or may not have happened; FlowForge will not repeat it automatically"
    return orchestration.Outcome{State: orchestration.NodeOutcomeUnknown, Error: nodeErr, ErrorClass: "ambiguous", AttemptStat: "OUTCOME_UNKNOWN"}
```

`OUTCOME_UNKNOWN` is a terminal node state. Propagation treats it like a failure, so the
execution stops (fail-fast, `node-failed`) and ends `FAILED`, with a message telling the user the
side effect may or may not have happened. The same decision is made when the worker vanishes
instead of reporting an error: lease recovery (`leaseRecoveryOutcome` in
[`reconcile.go`](../../services/engine/internal/orchestration/reconcile.go)) checks idempotency
before checking remaining attempts:

```go
func leaseRecoveryOutcome(stopReason *string, n *nodeRow) (state, code, message string) {
    switch {
    case stopReason != nil:
        return NodeCancelled, "cancelled", "worker lease expired while the execution was stopping"
    case !workflow.IsIdempotent(n.node):
        return NodeOutcomeUnknown, "outcome-unknown", "the worker lost its lease while performing a non-idempotent operation; the side effect may or may not have happened and will not be repeated automatically"
    case n.Attempt < n.MaxAttempts:
        return NodeRetryWait, "lease-expired", "the worker lost its lease; the attempt will be retried"
    default:
        return NodeFailed, "lease-expired", "the worker lost its lease on the final permitted attempt"
    }
}
```

### 5. Helping cooperating receivers deduplicate

If `sendIdempotencyKey: true` is set on an HTTP node, the worker sends a key that is stable across
every attempt of the same logical node execution:

```go
if send, _ := cfg["sendIdempotencyKey"].(bool); send {
    // Stable across attempts of the same logical node execution, so cooperating servers can
    // deduplicate retries.
    httpReq.Header.Set("Idempotency-Key", req.NodeExecutionID.String())
}
```

A receiver that honours `Idempotency-Key` can then make retries of a `POST` safe, and the author
can mark the node `idempotent: true` so ambiguous failures are retried instead of surfacing as
`OUTCOME_UNKNOWN`. FlowForge cannot verify that the receiver really deduplicates; that is the
author's assertion. The email node sets `Message-ID: <nodeExecutionId.attempt@flowforge>`, which
includes the attempt number and is therefore _not_ a cross-attempt deduplication key.

## Failure scenarios walked through

1. **SIGKILL after a non-idempotent POST was received.** (`ambiguous-side-effect` resilience
   scenario.) The fixture counts one request. The worker dies; its lease expires; the reconciler's
   `recoverLeases` sees a `RUNNING` node with an expired lease, `IsIdempotent` is false, so the node
   becomes `OUTCOME_UNKNOWN`, the attempt `ABANDONED`, and the execution `FAILED`. The fixture
   still counts one request.
2. **Same crash, but `GET`.** Lease recovery moves the node to `RETRY_WAIT` with
   `next_attempt_at = now` (if attempts remain) and a second request is sent. The external effect
   happened twice; for an idempotent operation that is by definition harmless.
3. **Worker commits the result, then crashes before `XACK`.** (`worker-crash-after-commit-before-ack`.)
   The message is redelivered. The claim finds the node `SUCCEEDED`, matches zero rows, and the
   message is acknowledged. One attempt row, one `node.succeeded` event.
4. **The API client times out and retries `POST …/executions` with the same key.** The second
   request waits on the advisory lock, finds the stored response and returns the same execution.
   With the same key and a different body it gets `409 idempotency-key-reuse`.
5. **A 500 response to a `POST`.** `classifyStatus` returns a _permanent_ failure for
   non-idempotent requests (the server may have done the work), so it is not retried and the node
   ends `FAILED`, not `OUTCOME_UNKNOWN`: FlowForge received a definite answer, even if that answer
   is "something went wrong on the server".

## Guarantees and what is explicitly not guaranteed

Guaranteed: no duplicate state transitions or events from duplicate messages; at most one
execution per idempotency key, webhook delivery key or schedule occurrence (within retention);
a non-idempotent node is never automatically re-executed after an ambiguous failure or lost
lease; attempts never exceed `max_attempts`.

Not guaranteed: that an idempotent node's side effect happens only once; that a node marked
`idempotent: true` is actually safe to repeat; that a node is never interrupted mid-request
(cancellation and fencing stop FlowForge from _recording_ a stale result, not the remote side from
having processed it); that external effects are undone on cancellation. There is no "mark
resolved" operation for `OUTCOME_UNKNOWN` in v1 — an operator checks the external system and
re-runs ([`engine-notes.md`](../verification/engine-notes.md), Known limitations). The threat
model lists this as accepted residual risk 1 ([`threat-model.md`](../security/threat-model.md)).

## Trade-offs and alternatives

- **Default by HTTP method.** Choosing `POST`/`PATCH` as non-idempotent is conservative: some
  `POST`s are safe, and those workflows see `OUTCOME_UNKNOWN` where a retry would have been fine.
  The override is explicit, per node.
- **Two-phase or saga patterns** require compensating actions defined by the author. FlowForge's
  declarative node set has no compensation step in v1.
- **Never retrying anything** would make every transient network error fatal. Retrying everything
  would duplicate payments. The class + idempotency matrix is the middle ground.

## How it is tested

- Integration ([`reliability_test.go`](../../services/engine/internal/itest/reliability_test.go)):
  `TestDuplicateDispatchMessages` (20 duplicate dispatch entries, two workers: one attempt, the
  fixture's `/sequence` counter reads 1, one `node.succeeded` event),
  `TestLeaseExpiryOnNonIdempotentNodeIsOutcomeUnknown`, `TestOutboxRepublishAfterCrashIsHarmless`;
  in [`triggers_test.go`](../../services/engine/internal/itest/triggers_test.go)
  `TestEmailDeliveryDisabledAndAmbiguous` (connection dropped after `DATA` → `OUTCOME_UNKNOWN`
  without retry) and `TestCredentialsAreDecryptedOnlyInWorkerAndNeverLeak` (asserts the
  `Idempotency-Key` header is sent).
- Unit: `TestIsIdempotent` ([`policy_test.go`](../../services/engine/internal/workflow/policy_test.go)),
  `TestHTTPRequestClassification` ([`nodes_test.go`](../../services/engine/internal/nodes/nodes_test.go)).
- API integration: "honours Idempotency-Key: replay, mismatch and concurrent duplicates" in
  [`workflows.int.test.ts`](../../apps/api/test/integration/workflows.int.test.ts) (five concurrent
  requests with one key) and "deduplicates replays and Idempotency-Key retries" in
  [`webhooks.int.test.ts`](../../apps/api/test/integration/webhooks.int.test.ts).
- Resilience ([`run.mjs`](../../tests/resilience/run.mjs)): `ambiguous-side-effect`,
  `duplicate-messages`, `worker-crash-after-commit-before-ack`, `relay-crash-after-publish`.
