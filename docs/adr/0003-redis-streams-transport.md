# ADR-0003: Redis Streams as the asynchronous transport

## Context

Ready work must reach many worker processes quickly, with acknowledgements and recovery of
messages held by crashed consumers.

## Decision

Redis Streams with consumer groups: `ff:orchestrator` (group `orchestrator`) and `ff:tasks`
(group `workers`). Consumers use blocking `XREADGROUP` with bounded `COUNT`, acknowledge only
after the outcome is durably committed (or the message is proven obsolete), reclaim abandoned
entries with `XAUTOCLAIM`, and dead-letter poison messages into PostgreSQL
(`queue_dead_letters`). Messages carry identifiers only. Redis pub/sub is used for best-effort
wake-ups (`ff:execution-events`, `ff:cancel`).

## Alternatives considered

- **PostgreSQL-only queue** (`SKIP LOCKED` polling): fewer moving parts; higher DB load and
  latency at scale. Our reconciler already polls PostgreSQL, so the system degrades to this mode
  if Redis is unavailable.
- **Kafka/NATS/RabbitMQ**: more operational weight than a single-host baseline justifies.

## Trade-offs

Redis is not durable enough to be the source of truth (AOF `everysec` can lose ~1 s). That is
acceptable only because PostgreSQL + reconciliation can regenerate any lost message (ADR-0004).

## Consequences

Losing Redis delays work (until the reconciler redispatches) but never loses executions.

## Known limitations

Stream trimming (`MAXLEN ~`) removes only old history; pending entries of dead consumers are
reclaimed first. A full Redis loss also drops pub/sub wake-ups, so SSE clients fall back to
their periodic database re-read.
