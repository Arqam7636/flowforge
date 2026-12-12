# ADR-0001: Node.js control plane and Go execution plane

## Context

FlowForge has two very different workloads: a request/response product API (auth, CRUD,
validation, SSE) that changes often and shares types with a TypeScript UI, and a long-running
execution plane that must manage concurrency, leases, timers and cancellation precisely under
partial failure.

## Decision

- **Control plane**: NestJS 12 on the Fastify adapter (TypeScript). It shares Zod contracts and the
  workflow validator with the web app (`packages/*`).
- **Execution plane**: Go. Two independently runnable binaries from one module —
  `orchestrator` (outbox relay, graph advancement, timers, reconciliation, scheduler) and
  `worker` (claims and executes node tasks) — plus `migrate` and the `fixtures` test service.
- The planes communicate only through PostgreSQL rows (executions, outbox) and Redis messages.
  HTTP handlers never execute workflows.

## Alternatives considered

- **All TypeScript** (BullMQ-style workers): one language, but weaker primitives for bounded
  concurrency, context cancellation and predictable memory under load.
- **All Go**: strong runtime, but loses type sharing with the UI and the productivity of the
  Nest ecosystem for the product API.
- **Temporal as the engine**: production-grade, but the point of this project is to build and
  explain the engine, and it adds a heavy mandatory dependency.

## Trade-offs

Two languages mean duplicated logic at the boundary (workflow validation, expression parsing,
encryption). This is mitigated by golden fixtures exercised by both test suites
(`tests/fixtures/**`), and by keeping the boundary narrow: the API never evaluates expressions or
advances executions; the engine never serves user-facing HTTP.

## Consequences

- Clear write ownership (see `docs/architecture/execution-semantics.md §4`).
- Each plane scales independently (`docker compose up --scale worker=4`).
- Contributors need both toolchains; `make bootstrap` installs both dependency sets.

## Known limitations

The TypeScript and Go validators can still drift on behaviour not covered by fixtures; any bug
found in one must add a fixture before it is fixed.
