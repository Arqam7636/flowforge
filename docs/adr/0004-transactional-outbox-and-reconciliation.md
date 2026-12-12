# ADR-0004: Transactional outbox and state-based reconciliation

## Context

Writing state to PostgreSQL and then publishing to Redis is a dual write: a crash in between
loses the message (stranded execution) or publishes for state that was rolled back.

## Decision

- Any transaction that creates asynchronous work inserts an `outbox_events` row in the same
  transaction. A relay in the orchestrator claims pending rows (`FOR UPDATE SKIP LOCKED`, short
  claim lease), publishes outside the transaction, then marks them published. A
  `pg_notify` trigger wakes the relay; polling is the fallback.
- Duplicate publication (crash after `XADD`, before marking) is expected and harmless because
  every consumer is idempotent against durable state.
- A **reconciler** does not trust the outbox either: it periodically scans durable state
  (QUEUED executions, READY nodes with old `dispatched_at`, expired leases, unpropagated terminal
  nodes, stalled executions) and re-inserts outbox rows. This recovers work even when Redis lost
  messages that the outbox had already marked published.

## Alternatives considered

- CDC (Debezium/logical replication): robust but heavy for a single-host product.
- Publishing directly after commit with retries: loses messages on crash.

## Trade-offs

Added latency (relay hop) of a few milliseconds with NOTIFY; outbox rows must be cleaned up
(retention job).

## Consequences

Recovery is driven by state, not by message history, so it is safe to run concurrently in
several orchestrator replicas and cannot loop: redispatch is rate-limited per row.

## Known limitations

Recovery latency is bounded by `ENGINE_REDISPATCH_AFTER` (default 10 s).
