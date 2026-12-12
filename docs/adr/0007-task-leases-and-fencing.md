# ADR-0007: Task leases and fencing tokens

## Context

Workers crash, pause (GC, VM migration) or lose network. A paused worker may wake up after its
work was given to another worker and try to write a stale result.

## Decision

- Claiming a node sets `state = RUNNING`, `lease_owner`, `lease_expires_at = now() + lease` and
  increments `fencing_token`, all in one conditional update. Heartbeats extend the lease only
  while `fencing_token` still matches.
- Every final write includes `AND state = 'RUNNING' AND fencing_token = $token`; zero rows means
  the result is stale and is discarded. A database trigger also forbids decreasing tokens and
  rewriting terminal rows.
- The reconciler recovers expired leases using database time (`now()`): retry if the operation
  is idempotent and attempts remain, `OUTCOME_UNKNOWN` if not, `CANCELLED` if the execution is
  stopping.
- Leases live on `node_executions` rather than a separate `task_leases` table because a node has
  at most one active attempt; keeping lease and state in one row makes claim/renew/complete
  single-row compare-and-set operations.

## Alternatives considered

Redis-based locks (Redlock) — not safe for correctness without fencing and not durable.

## Consequences

Clock skew between processes does not matter; only the database clock is compared.

## Known limitations

Fencing cannot stop side effects already issued by a stale worker (see ADR-0006).
