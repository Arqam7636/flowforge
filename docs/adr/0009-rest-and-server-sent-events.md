# ADR-0009: REST and Server-Sent Events

## Context

The UI needs live execution progress; updates flow only server → browser.

## Decision

A versioned REST API (`/api/v1`, OpenAPI 3.1 generated from Zod contracts, RFC 9457 errors)
plus SSE for execution streams. Events are persisted with a per-execution monotonic `seq`;
the stream replays from `Last-Event-ID`, then follows live updates woken by Redis pub/sub but
always re-read from PostgreSQL. A `reset` event tells clients whose cursor predates retained
history to reload the snapshot.

## Alternatives considered

WebSockets (bidirectional, needs its own auth/CSRF story; unnecessary); polling only (slower,
more load).

## Consequences

SSE works through Caddy with buffering disabled; reconnection is built into `EventSource`.

## Known limitations

HTTP/1.1 browsers limit concurrent SSE connections per origin (~6); the UI opens at most one
stream per open execution view. Per-user and global connection caps protect the API.
