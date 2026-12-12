# ADR-0002: PostgreSQL as the authoritative state store and single migration system

## Context

Workflow executions must survive process crashes, Redis data loss and redeploys. Two
languages access the same schema (Drizzle in TypeScript, sqlc in Go), which invites schema drift.

## Decision

- PostgreSQL 18 holds all durable state: definitions, versions, executions, node and edge state,
  attempts, leases, timers, outbox, events, credentials, audit history.
- Versioned SQL migrations in `database/migrations` (goose format) are the **only** schema
  definition. They are applied by a one-shot `migrate` job (advisory-locked), never by service
  replicas at startup.
- sqlc generates Go bindings from the same migrations. The Drizzle schema in `apps/api` is
  hand-written to mirror them and is verified by an integration test against
  `information_schema`; `drizzle-kit generate/push` is never used.
- State-machine rules are enforced twice: by conditional updates in code and by `BEFORE UPDATE`
  triggers that reject illegal transitions, rewrites of terminal rows and decreasing fencing
  tokens.
- UUIDv7 primary keys (`uuidv7()`, native in PG 18) give time-ordered ids that suit cursor
  pagination and B-tree locality.

## Alternatives considered

- Drizzle-kit as migration authority (Go side would have to follow TS tooling).
- Running migrations on service start (races between replicas; unsafe rollbacks).
- Event-sourcing only (more complex queries and projections for a v1).

## Trade-offs

Triggers add a small write cost and make some bugs surface as SQL errors rather than silent
corruption — which is the intent.

## Consequences

Every schema change is a reviewed SQL file. CI applies all migrations to an empty database and
runs the drift checks.

## Known limitations

Single primary: write throughput is bounded by one PostgreSQL instance. Partitioning of
`execution_events`/`node_attempts` is a documented future step.
