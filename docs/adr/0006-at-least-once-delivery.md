# ADR-0006: At-least-once delivery semantics

## Context

Distributed systems cannot provide exactly-once execution of arbitrary external side effects.

## Decision

- Message delivery is **at least once**. Durable state transitions are **effectively once**:
  they are conditional updates (`WHERE state = $expected AND fencing_token = $token`) protected by
  unique constraints, so duplicates are no-ops.
- Logical node execution can happen more than once (crash after the HTTP call, before commit).
  For idempotent operations (GET/PUT/DELETE, or POST marked idempotent / sending a stable
  `Idempotency-Key`), FlowForge retries. For non-idempotent operations whose outcome is
  ambiguous (timeout after the request was written, connection reset, lost lease), the node
  becomes `OUTCOME_UNKNOWN` and the workflow fails; an operator decides what to do.

## Alternatives considered

Claiming exactly-once (misleading); disabling retries entirely (poor reliability for safe
operations).

## Consequences

The UI and docs explain `OUTCOME_UNKNOWN`. The resilience suite demonstrates both duplicate
suppression of state transitions and the possibility of duplicate external effects.

## Known limitations

A stale worker that lost its lease may already have sent a request before it is fenced out;
fencing prevents corrupting state, not the external effect (ADR-0007).
