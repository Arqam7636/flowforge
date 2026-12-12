# Architecture

FlowForge is a self-hostable workflow orchestration platform made of a TypeScript control plane,
a Go execution plane, PostgreSQL as the source of truth and Redis as transport.

- Normative specs: [execution semantics](execution-semantics.md), [expressions](expressions.md),
  [data model](data-model.md), [credential encryption](../security/credential-encryption.md).
- Decisions: [ADRs](../adr/README.md). Deep dives: [docs/deep-dives](../deep-dives/README.md).

## 1. System context

```mermaid
flowchart LR
    dev([Developer / operator]) -- browser: REST + SSE --> ff[FlowForge]
    ext([External systems]) -- signed webhooks --> ff
    ff -- HTTP Request node<br/>(SSRF policy) --> apis([Third-party / internal APIs])
    ff -- SMTP --> mail([Mail server])
    ops([Prometheus / Grafana / OTel backend]) -. scrape / OTLP .- ff
```

## 2. Containers and data ownership

```mermaid
flowchart TB
    subgraph edge[Edge]
      caddy[Caddy<br/>TLS, static SPA, /api proxy, CSP]
    end
    subgraph cp[Control plane - TypeScript]
      web[React SPA<br/>apps/web]
      api[NestJS + Fastify API<br/>apps/api]
    end
    subgraph ep[Execution plane - Go]
      orch[Orchestrator<br/>relay · advance · timers · reconciler · scheduler]
      worker[Workers ×N<br/>claim · execute · fenced complete]
    end
    pg[(PostgreSQL 18<br/>source of truth)]
    redis[(Redis 8<br/>Streams + pub/sub)]

    web -->|REST, SSE| caddy --> api
    api -->|definitions, versions, credentials,<br/>executions INSERT + outbox, cancel| pg
    api -->|wake-ups: ff:execution-events| redis
    orch -->|claim outbox, advance graph,<br/>timers, schedules, recovery| pg
    orch -->|XADD ff:tasks / ff:orchestrator| redis
    redis -->|XREADGROUP ff:orchestrator| orch
    redis -->|XREADGROUP ff:tasks| worker
    worker -->|claim, heartbeat, fenced result + outbox| pg
    worker -->|SSRF-safe HTTP, SMTP| ext[(External services)]
```

| Data                                                                                | Written by                    | Read by            |
| ----------------------------------------------------------------------------------- | ----------------------------- | ------------------ |
| users, sessions, workspaces, members, invitations, audit                            | API                           | API                |
| workflows, drafts, versions, credentials, webhook endpoints                         | API                           | API, engine (read) |
| executions (create, cancel request)                                                 | API, scheduler                | all                |
| executions (all other transitions), node_executions, execution_edges, node_attempts | orchestrator, worker (fenced) | API (read)         |
| execution_events                                                                    | API (first event), engine     | API → SSE          |
| outbox_events                                                                       | API, engine                   | orchestrator relay |
| workflow_schedules.cron/tz/enabled                                                  | API                           | scheduler          |
| workflow_schedules.next/last fire, scheduled_occurrences                            | scheduler                     | API (read)         |

## 3. Execution lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant U as Browser
    participant A as API
    participant P as PostgreSQL
    participant R as Relay (orchestrator)
    participant S as Redis Streams
    participant O as Orchestrator
    participant W as Worker
    U->>A: POST /workflows/{id}/executions (Idempotency-Key)
    A->>P: tx: INSERT execution(QUEUED) + event#1 + outbox(execution.start)
    A-->>U: 202 {executionId}
    P-->>R: NOTIFY flowforge_outbox
    R->>P: claim outbox rows (SKIP LOCKED)
    R->>S: XADD ff:orchestrator {execution.start}
    R->>P: mark published
    S->>O: XREADGROUP
    O->>P: tx: lock execution, init nodes/edges, trigger SUCCEEDED,<br/>RUNNING, advance → READY + outbox(node.dispatch)
    O->>S: XACK
    R->>S: XADD ff:tasks {node.dispatch}
    S->>W: XREADGROUP
    W->>P: tx: claim (READY→RUNNING, fencing_token+1, lease)
    W->>W: execute handler (no tx), heartbeat renews lease
    W->>P: tx: fenced result + attempt + events + outbox(execution.advance)
    W->>S: XACK
    S->>O: execution.advance
    O->>P: tx: resolve edges, ready/skip nodes, finalize when done
    U->>A: GET /executions/{id}/stream (Last-Event-ID)
    A->>P: replay events > cursor, then live (pub/sub wake-ups)
```

## 4. Execution engine internals

```mermaid
flowchart LR
    subgraph orchestrator
      relay[Outbox relay<br/>NOTIFY + poll]
      consumer[Stream consumer<br/>start / advance / cancel]
      timers[Timers<br/>retry wake, delay wake,<br/>deadlines, queue expiry]
      recon[Reconciler<br/>redispatch, lease expiry,<br/>stalled executions]
      sched[Scheduler<br/>cron + tz, dedupe]
      retention[Retention cleanup]
    end
    subgraph worker
      reader[Stream reader<br/>COUNT = free slots]
      pool[Bounded pool<br/>WORKER_CONCURRENCY]
      hb[Heartbeat / lease renew]
      nodes[Node handlers<br/>http · condition · transform ·<br/>merge · log · email]
      autoclaim[XAUTOCLAIM sweeper]
    end
    reader --> pool --> nodes
    pool --> hb
```

## 5. Retry, cancellation and recovery

```mermaid
flowchart TD
    run[RUNNING attempt n] -->|success| ok[SUCCEEDED]
    run -->|retryable, n < max| rw[RETRY_WAIT<br/>next_attempt_at persisted]
    rw -->|timer loop: due| ready[READY → dispatch]
    ready --> run
    run -->|permanent / retries exhausted| failed[FAILED → stop_reason=FAILED]
    run -->|ambiguous + non-idempotent| unknown[OUTCOME_UNKNOWN → stop_reason=FAILED]
    run -->|lease expired| rec{reconciler}
    rec -->|stopping| cancelled[CANCELLED]
    rec -->|idempotent, attempts left| rw
    rec -->|non-idempotent| unknown
```

Cancellation: the API sets `stop_reason=CANCELLED` and `CANCELLING` (or cancels a `QUEUED`
execution directly) and enqueues `execution.cancel`. The orchestrator cancels all non-running
nodes; workers learn of cancellation from `ff:cancel` pub/sub (fast path) or their next lease
renewal (durable path), cancel the handler context and record `CANCELLED`. The execution reaches
`CANCELLED` only when no node is `RUNNING`. External side effects already performed are not
undone.

## 6. Authentication and authorization

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as API
    participant P as PostgreSQL
    B->>A: POST /auth/login (email, password)
    A->>P: SELECT user; argon2id verify (dummy hash if no user)
    A->>P: INSERT session (sha256(token))
    A-->>B: Set-Cookie ff_session (HttpOnly, SameSite=Lax, Secure in prod)
    B->>A: GET /auth/me → csrfToken = HMAC(secret, session id)
    B->>A: POST /workspaces/{ws}/... + X-CSRF-Token + Origin
    A->>A: session valid? CSRF ok? origin allowed?
    A->>P: membership(ws, user) → role → permission matrix
    A-->>B: 404 if not a member · 403 if role lacks permission
```

## 7. Credential encryption

```mermaid
flowchart LR
    ui[UI form<br/>write-only] -->|TLS| api[API]
    api -->|AES-256-GCM, active key,<br/>AAD = ws|id|type|version| pg[(credentials<br/>key_id, nonce, ciphertext)]
    pg --> worker[Worker]
    worker -->|decrypt with key_id from keyring,<br/>same AAD| use[Inject into HTTP/SMTP request]
```

## 8. Deployment (single host)

```mermaid
flowchart TB
    internet((Internet)) -->|443| caddy
    subgraph host[Linux host - Docker Compose]
      caddy[Caddy: TLS + SPA + /api] --> api
      api --> pg[(PostgreSQL)]
      api --> redis[(Redis)]
      orch[orchestrator ×1-2] --> pg
      orch --> redis
      workers[worker ×N] --> pg
      workers --> redis
      migrate[migrate job] -.-> pg
    end
    pg -. optional: managed PostgreSQL (TLS) .- ext1[(External DB)]
    redis -. optional: managed Redis (TLS) .- ext2[(External Redis)]
```

Only Caddy publishes ports. PostgreSQL and Redis live on an internal network. See
[`docs/operations`](../operations/README.md).
