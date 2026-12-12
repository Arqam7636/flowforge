# Deep dives

Design write-ups for the parts of FlowForge that are hardest to get right in a distributed system.
Each one states the problem, the design, how the code implements it (with excerpts copied from the
repository), failure scenarios walked through step by step, what is and is not guaranteed, the
trade-offs, and which tests exercise it.

The normative contract is [`docs/architecture/execution-semantics.md`](../architecture/execution-semantics.md);
these articles explain and justify it. Where an article describes behaviour that was derived from
reading the code but is not covered by a test, it says so.

| #   | Article                                                                                | Core question                                                                           |
| --- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 01  | [The DAG execution engine](01-dag-execution-engine.md)                                 | How does a graph advance safely when any replica can receive any message, twice?        |
| 02  | [Durable retries, delays and deadlines](02-durable-retries.md)                         | How does "retry in 30 s" survive every process restarting?                              |
| 03  | ["Exactly once" is a myth](03-exactly-once-is-a-myth.md)                               | What can a workflow engine honestly promise about external side effects?                |
| 04  | [Worker leases, heartbeats and fencing tokens](04-leases-and-fencing.md)               | How is a stalled worker stopped from overwriting newer results?                         |
| 05  | [The transactional outbox](05-transactional-outbox.md)                                 | How is a committed state change guaranteed to produce its follow-up message?            |
| 06  | [Reconciliation](06-reconciliation.md)                                                 | How does work recover when Redis loses messages or a stream is deleted?                 |
| 07  | [Workspace isolation and credential security](07-isolation-and-credentials.md)         | How are tenants kept apart and secrets kept out of everything but the outgoing request? |
| 08  | [Observability for distributed failures](08-observability-for-distributed-failures.md) | How do you find out why one execution is stuck?                                         |

## Suggested reading order

01 → 05 → 06 → 04 → 02 → 03 follows a message from creation to completion and then through its
failure modes. 07 and 08 stand alone.

## Where the code lives

| Concern                                                                | Code                                                                                                                                                               |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| State transitions (start, advance, timers, reconcile, claim, complete) | [`services/engine/internal/orchestration`](../../services/engine/internal/orchestration)                                                                           |
| Worker runtime                                                         | [`services/engine/internal/execution`](../../services/engine/internal/execution)                                                                                   |
| Outbox relay                                                           | [`services/engine/internal/relay`](../../services/engine/internal/relay)                                                                                           |
| Redis Streams client                                                   | [`services/engine/internal/queue`](../../services/engine/internal/queue)                                                                                           |
| SQL (sqlc)                                                             | [`database/queries`](../../database/queries)                                                                                                                       |
| Schema, triggers, constraints                                          | [`database/migrations`](../../database/migrations)                                                                                                                 |
| Execution creation, cancel, SSE                                        | [`apps/api/src/executions`](../../apps/api/src/executions)                                                                                                         |
| Authorization                                                          | [`apps/api/src/auth/auth.guard.ts`](../../apps/api/src/auth/auth.guard.ts), [`packages/contracts/src/permissions.ts`](../../packages/contracts/src/permissions.ts) |

## Tests referenced

- Go integration tests (Testcontainers, real PostgreSQL 18.7 and Redis 8.6.10):
  [`services/engine/internal/itest`](../../services/engine/internal/itest), run with
  `go test -tags integration ./internal/itest/` from `services/engine`.
- Fault-injection scenarios against the compose stack:
  [`tests/resilience/run.mjs`](../../tests/resilience/run.mjs). A recorded run is in
  [`docs/verification/evidence/resilience-2026-12-12.json`](../verification/evidence/resilience-2026-12-12.json)
  (13 scenarios, all reported as passed).
- API tests: [`apps/api/test`](../../apps/api/test) (unit and Testcontainers integration).
- Browser journeys: [`tests/e2e/specs`](../../tests/e2e/specs).

Results of the suites are recorded in [`docs/verification`](../verification); these articles do not
restate numbers that are not in those files.
