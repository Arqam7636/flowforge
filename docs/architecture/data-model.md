# Data model

The schema is defined only by `database/migrations/*.sql` (ADR-0002). This page explains it.

## Entity relationships

```mermaid
erDiagram
    users ||--o{ sessions : has
    users ||--o{ password_reset_tokens : has
    users ||--o{ workspace_members : "belongs via"
    workspaces ||--o{ workspace_members : has
    workspaces ||--o{ workspace_invitations : has
    workspaces ||--o{ audit_logs : records
    workspaces ||--o{ workflows : owns
    workspaces ||--o{ credentials : owns
    workflows ||--|| workflow_drafts : "has one"
    workflows ||--o{ workflow_versions : publishes
    workflows ||--o| workflow_schedules : "scheduled by"
    workflows ||--o| webhook_endpoints : "triggered by"
    workflow_schedules ||--o{ scheduled_occurrences : fires
    webhook_endpoints ||--o{ webhook_deliveries : receives
    workflow_versions ||--o{ executions : "runs as"
    executions ||--o{ node_executions : contains
    executions ||--o{ execution_edges : resolves
    executions ||--o{ execution_events : emits
    node_executions ||--o{ node_attempts : tries
    executions |o--o{ executions : "rerun of"
    workspaces ||--o{ idempotency_records : scopes

    workflows { uuid id PK; uuid workspace_id FK; text status; int latest_version }
    workflow_versions { uuid id PK; int version; jsonb definition; text definition_hash }
    executions { uuid id PK; text status; text stop_reason; bigint event_seq; timestamptz deadline_at }
    node_executions { uuid id PK; text state; int attempt; bigint fencing_token; timestamptz lease_expires_at; timestamptz next_attempt_at }
    execution_edges { text edge_id PK; text state }
    execution_events { bigint seq PK; text type; jsonb payload }
    outbox_events { bigint id PK; text topic; jsonb payload; timestamptz published_at }
    credentials { uuid id PK; text key_id; bytea nonce; bytea ciphertext; int version }
```

`outbox_events` and `queue_dead_letters` are infrastructure tables without foreign keys (they
must accept rows even while related data is being archived).

## Tenant consistency

Child tables carry `workspace_id` and reference parents through composite keys such as
`FOREIGN KEY (workspace_id, workflow_id) REFERENCES workflows (workspace_id, id)`. A row can
therefore never point at a parent in another workspace, even if application code had a bug.

## Constraints that encode invariants

| Invariant                                                                                  | Mechanism                                                                  |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| One owner per workspace                                                                    | partial unique index `workspace_members_single_owner`                      |
| Published versions immutable                                                               | `workflow_versions_no_update` trigger                                      |
| Legal execution / node transitions only; terminal rows immutable; fencing tokens monotonic | `executions_transition_guard`, `node_executions_transition_guard` triggers |
| `RUNNING` nodes always have a lease                                                        | `node_executions_running_lease` check                                      |
| Waiting nodes always have a wake-up time                                                   | `node_executions_wait_time` check                                          |
| `stop_reason` written once                                                                 | trigger                                                                    |
| One execution per schedule occurrence                                                      | PK `(schedule_id, fire_at)`                                                |
| Webhook delivery accepted once                                                             | PK `(endpoint_id, delivery_key)`                                           |
| Idempotency keys scoped per workspace + operation                                          | PK `(workspace_id, scope, idempotency_key)`                                |
| Payload bounds                                                                             | `pg_column_size` checks on JSONB columns                                   |

## Indexes and query patterns

| Query                                                 | Index                                                                                       |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Execution history by workspace (newest first, cursor) | `executions_workspace_cursor_idx (workspace_id, created_at DESC, id DESC)`                  |
| History filtered by workflow                          | `executions_workflow_cursor_idx`                                                            |
| Status filter / dashboard counts                      | `executions_workspace_status_idx`                                                           |
| Engine scans of active executions                     | partial `executions_active_idx`, `executions_deadline_idx`, `executions_queue_expiry_idx`   |
| Due retries / delays                                  | partial `node_executions_timers_idx (next_attempt_at) WHERE state IN (RETRY_WAIT, WAITING)` |
| Expired leases                                        | partial `node_executions_leases_idx WHERE state = RUNNING`                                  |
| Undispatched / stale READY nodes                      | partial `node_executions_ready_idx`                                                         |
| Pending outbox                                        | partial `outbox_events_pending_idx (available_at, id) WHERE published_at IS NULL`           |
| Due schedules                                         | partial `workflow_schedules_due_idx WHERE enabled`                                          |
| Audit history                                         | `audit_logs_workspace_cursor_idx`                                                           |

Partial indexes keep engine scans proportional to _active_ work, not to history size.

## Pagination

Execution and audit histories use keyset (cursor) pagination on `(created_at, id)` descending:
`WHERE workspace_id = $1 AND (created_at, id) < ($cursorTime, $cursorId) ORDER BY created_at
DESC, id DESC LIMIT $n+1`. Cost is O(log n + page) regardless of depth. Cursors are opaque
base64url-encoded JSON. Workflow lists sort by `updated_at`, `name` or `created_at` with the same
technique.

## Transactions and locking

- All execution state changes lock the `executions` row first (`FOR UPDATE`), serializing
  writers per execution; see `execution-semantics.md §5`.
- Draft saves: `UPDATE workflow_drafts … WHERE workflow_id = $1 AND revision = $expected`
  (optimistic). Publishing locks the workflow row (`FOR UPDATE`) to serialize concurrent
  publishes, then inserts version `latest_version + 1`.
- Engine batch scans use `FOR UPDATE SKIP LOCKED` so replicas share work without blocking.
- Workspace execution limits: the orchestrator locks the workspace row while counting running
  executions, so concurrent starts cannot exceed the limit.

## Retention and deletion

| Data                                                   | Policy (defaults, configurable)                                                                                   |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Terminal executions (+ nodes, attempts, edges, events) | deleted after `ENGINE_RETENTION_DAYS` (30) by the orchestrator retention job; active executions are never touched |
| Published outbox rows                                  | deleted after 24 h                                                                                                |
| Webhook delivery records                               | deleted after 24 h (well beyond the 5-minute signature window)                                                    |
| Idempotency records                                    | deleted after `expires_at` (24 h)                                                                                 |
| Expired/revoked sessions, used reset tokens            | deleted after 30 days                                                                                             |
| Audit logs                                             | retained 365 days (`AUDIT_RETENTION_DAYS`)                                                                        |
| Credentials                                            | revocation is a soft delete (row kept for audit, unusable); hard delete only with the workspace                   |
| Workspaces                                             | deleting a workspace cascades to all its data                                                                     |

Archival: operators who need longer execution history should export with `pg_dump --table` or
logical replication before the retention window; built-in archival to object storage is a
future enhancement.
