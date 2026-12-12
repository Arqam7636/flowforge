# ADR-0005: DAG execution model with explicit edge resolution

## Context

Workflows branch (conditions), fan out (parallel requests) and join (merge). Joins after
conditional branches must not deadlock waiting for a branch that will never run.

## Decision

- Workflows are DAGs with exactly one trigger; cycles are rejected (Kahn's algorithm with a
  sorted ready set → deterministic order, O((V+E) log V)).
- Each execution materialises `execution_edges` with state `UNRESOLVED | ACTIVE | INACTIVE`.
  A finished node resolves its outgoing edges (condition: only the selected handle is ACTIVE).
  A pending node becomes READY when all incoming edges are resolved and at least one is ACTIVE,
  or SKIPPED (propagating INACTIVE) when all are inactive.
- Only `merge` nodes accept more than one incoming edge (validator rule). Merge implements an
  **all-resolved join**: it runs once every input is resolved and outputs active branches sorted
  by source node id, listing skipped branches separately.
- Fail-fast: a permanently failed active node sets `stop_reason = FAILED`; no new work starts,
  waiting nodes are cancelled, running nodes are signalled, then the execution finalises.

## Alternatives considered

- Token-passing/Petri-net semantics (more expressive; harder to explain and verify).
- "Any-of" joins (race-prone output ordering).
- Error branches/continue-on-failure (deferred to a later version).

## Consequences

The orchestrator's `advance` step is a pure function of durable rows, so duplicate or replayed
messages cannot cause double scheduling.

## Known limitations

No loops, no dynamic graph mutation, no per-branch error handling in v1.
