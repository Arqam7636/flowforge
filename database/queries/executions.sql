-- Engine queries for executions, node executions, edges and events.
-- Every state-changing transaction locks the executions row first (execution-semantics.md §5).

-- name: LockExecution :one
SELECT id, workspace_id, workflow_id, workflow_version_id, workflow_version, status, trigger_type,
       trigger_input, stop_reason, error, queue_expires_at, started_at, deadline_at, finished_at,
       event_seq, trace_parent, created_at, statement_timestamp()::timestamptz AS db_now
FROM executions
WHERE id = $1
FOR UPDATE;

-- name: LockExecutionSkipLocked :one
SELECT id, workspace_id, workflow_id, workflow_version_id, workflow_version, status, trigger_type,
       trigger_input, stop_reason, error, queue_expires_at, started_at, deadline_at, finished_at,
       event_seq, trace_parent, created_at, statement_timestamp()::timestamptz AS db_now
FROM executions
WHERE id = $1
FOR UPDATE SKIP LOCKED;

-- name: SaveExecution :exec
UPDATE executions
SET status = $2, stop_reason = $3, error = $4, started_at = $5, deadline_at = $6,
    finished_at = $7, event_seq = $8, last_progress_at = $9
WHERE id = $1;

-- name: GetVersionDefinition :one
SELECT definition, definition_hash
FROM workflow_versions
WHERE id = $1 AND workspace_id = $2;

-- name: LockWorkspaceLimits :one
SELECT max_concurrent_executions FROM workspaces WHERE id = $1 FOR UPDATE;

-- name: CountRunningExecutionsInWorkspace :one
SELECT count(*) FROM executions
WHERE workspace_id = $1 AND status IN ('RUNNING', 'CANCELLING');

-- name: CountRunningExecutionsGlobal :one
SELECT count(*) FROM executions WHERE status IN ('RUNNING', 'CANCELLING');

-- name: AdvisoryXactLock :exec
SELECT pg_advisory_xact_lock($1::bigint);

-- name: CopyNodeExecutions :copyfrom
INSERT INTO node_executions (execution_id, workspace_id, node_id, node_type, type_version, state,
                             max_attempts, output, started_at, finished_at, ready_at)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11);

-- name: CopyExecutionEdges :copyfrom
INSERT INTO execution_edges (execution_id, edge_id, source_node_id, source_handle, target_node_id, state)
VALUES ($1, $2, $3, $4, $5, $6);

-- name: ListNodeExecutions :many
SELECT id, node_id, node_type, type_version, state, attempt, max_attempts, ready_at, dispatched_at,
       next_attempt_at, started_at, finished_at, lease_owner, lease_expires_at, fencing_token,
       output, error, propagated_at
FROM node_executions
WHERE execution_id = $1
ORDER BY node_id;

-- name: ListExecutionEdges :many
SELECT edge_id, source_node_id, source_handle, target_node_id, state
FROM execution_edges
WHERE execution_id = $1
ORDER BY edge_id;

-- name: UpdateEdgeState :exec
UPDATE execution_edges SET state = $3
WHERE execution_id = $1 AND edge_id = $2 AND state = 'UNRESOLVED';

-- Orchestrator write-back of a node it owns. Never touches lease columns, attempt or the
-- fencing token, which belong to the worker protocol. Conditional on the state that was read.
-- name: SaveNodeExecution :execrows
UPDATE node_executions
SET state = sqlc.arg(new_state), ready_at = sqlc.arg(ready_at), dispatched_at = sqlc.arg(dispatched_at),
    next_attempt_at = sqlc.arg(next_attempt_at), started_at = sqlc.arg(started_at),
    finished_at = sqlc.arg(finished_at), output = sqlc.arg(output), error = sqlc.arg(error),
    propagated_at = sqlc.arg(propagated_at)
WHERE id = sqlc.arg(id) AND state = sqlc.arg(expected_state);

-- name: InsertExecutionEvent :exec
INSERT INTO execution_events (execution_id, seq, workspace_id, type, node_id, attempt, payload)
VALUES ($1, $2, $3, $4, $5, $6, $7);

-- name: InsertOutboxEvent :exec
INSERT INTO outbox_events (topic, execution_id, payload, available_at)
VALUES ($1, $2, $3, coalesce(sqlc.narg(available_at)::timestamptz, now()));

-- name: ListNodeOutputs :many
SELECT node_id, state, output FROM node_executions WHERE execution_id = $1;

-- Lease recovery: only applies while the lease is still expired and the token unchanged.
-- name: RecoverExpiredNode :execrows
UPDATE node_executions
SET state = sqlc.arg(new_state), lease_owner = NULL, lease_expires_at = NULL,
    next_attempt_at = sqlc.arg(next_attempt_at), finished_at = sqlc.arg(finished_at),
    error = sqlc.arg(error), dispatched_at = NULL
WHERE id = sqlc.arg(id) AND state = 'RUNNING' AND fencing_token = sqlc.arg(fencing_token)
  AND lease_expires_at < statement_timestamp();

-- name: CancelRunningNodeAfterStop :execrows
UPDATE node_executions
SET state = 'CANCELLED', lease_owner = NULL, lease_expires_at = NULL, finished_at = statement_timestamp(),
    error = sqlc.arg(error), dispatched_at = NULL
WHERE id = sqlc.arg(id) AND state = 'RUNNING' AND fencing_token = sqlc.arg(fencing_token);

-- name: AbandonAttempt :exec
UPDATE node_attempts
SET status = 'ABANDONED', finished_at = statement_timestamp(), error = $3, error_class = $4
WHERE node_execution_id = $1 AND attempt = $2 AND status = 'RUNNING';

-- ---- Candidate scans (bounded, index-backed) ------------------------------------------

-- name: DueTimerExecutions :many
SELECT DISTINCT execution_id FROM node_executions
WHERE state IN ('RETRY_WAIT', 'WAITING') AND next_attempt_at <= statement_timestamp()
LIMIT $1;

-- name: DeadlineExecutions :many
SELECT id FROM executions
WHERE status IN ('RUNNING', 'CANCELLING') AND deadline_at <= statement_timestamp() AND stop_reason IS NULL
LIMIT $1;

-- name: ExpiredQueuedExecutions :many
SELECT id FROM executions
WHERE status = 'QUEUED' AND queue_expires_at <= statement_timestamp()
LIMIT $1;

-- name: StaleQueuedExecutions :many
SELECT id FROM executions
WHERE status = 'QUEUED' AND created_at < statement_timestamp() - make_interval(secs => sqlc.arg(age_seconds)::double precision)
ORDER BY created_at
LIMIT sqlc.arg(max_rows);

-- name: ExpiredLeaseExecutions :many
SELECT DISTINCT execution_id FROM node_executions
WHERE state = 'RUNNING' AND lease_expires_at < statement_timestamp()
LIMIT $1;

-- name: StaleReadyExecutions :many
SELECT DISTINCT execution_id FROM node_executions
WHERE state = 'READY' AND dispatched_at IS NOT NULL
  AND dispatched_at < statement_timestamp() - make_interval(secs => sqlc.arg(age_seconds)::double precision)
LIMIT sqlc.arg(max_rows);

-- name: UnpropagatedExecutions :many
SELECT DISTINCT execution_id FROM node_executions
WHERE propagated_at IS NULL
  AND state IN ('SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED', 'TIMED_OUT', 'OUTCOME_UNKNOWN')
  AND updated_at < statement_timestamp() - make_interval(secs => sqlc.arg(age_seconds)::double precision)
LIMIT sqlc.arg(max_rows);

-- name: StalledExecutions :many
SELECT id FROM executions
WHERE status IN ('RUNNING', 'CANCELLING')
  AND last_progress_at < statement_timestamp() - make_interval(secs => sqlc.arg(age_seconds)::double precision)
ORDER BY last_progress_at
LIMIT sqlc.arg(max_rows);

-- ---- Worker protocol ------------------------------------------------------------------

-- name: CountRunningNodesInWorkspace :one
SELECT count(*) FROM node_executions WHERE workspace_id = $1 AND state = 'RUNNING';

-- name: ClaimNodeExecution :one
UPDATE node_executions
SET state = 'RUNNING', attempt = attempt + 1, fencing_token = fencing_token + 1,
    lease_owner = sqlc.arg(worker_id),
    lease_expires_at = statement_timestamp() + make_interval(secs => sqlc.arg(lease_seconds)::double precision),
    started_at = coalesce(started_at, statement_timestamp())
WHERE id = sqlc.arg(id) AND execution_id = sqlc.arg(execution_id) AND state = 'READY' AND attempt < max_attempts
RETURNING node_id, node_type, type_version, attempt, max_attempts, fencing_token, workspace_id;

-- name: InsertNodeAttempt :exec
INSERT INTO node_attempts (node_execution_id, execution_id, node_id, attempt, fencing_token, worker_id)
VALUES ($1, $2, $3, $4, $5, $6);

-- name: RenewLease :one
UPDATE node_executions n
SET lease_expires_at = statement_timestamp() + make_interval(secs => sqlc.arg(lease_seconds)::double precision)
FROM executions e
WHERE n.id = sqlc.arg(id) AND n.state = 'RUNNING' AND n.fencing_token = sqlc.arg(fencing_token)
  AND e.id = n.execution_id
RETURNING e.stop_reason;

-- name: CompleteNodeExecution :execrows
UPDATE node_executions
SET state = sqlc.arg(new_state), output = sqlc.arg(output), error = sqlc.arg(error),
    finished_at = sqlc.narg(finished_at), next_attempt_at = sqlc.narg(next_attempt_at),
    lease_owner = NULL, lease_expires_at = NULL, dispatched_at = NULL
WHERE id = sqlc.arg(id) AND state = 'RUNNING' AND fencing_token = sqlc.arg(fencing_token);

-- name: FinishNodeAttempt :exec
UPDATE node_attempts
SET status = $3, error_class = $4, error = $5, output_bytes = $6, finished_at = statement_timestamp()
WHERE node_execution_id = $1 AND attempt = $2 AND status = 'RUNNING';

-- name: CountRecentEmailAttempts :one
SELECT count(*) FROM node_attempts a
JOIN node_executions n ON n.id = a.node_execution_id
WHERE n.workspace_id = $1 AND n.node_type = 'email_notification'
  AND a.started_at > statement_timestamp() - interval '1 hour';

-- name: GetActiveCredential :one
SELECT id, type, version, key_id, nonce, ciphertext
FROM credentials
WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL;

-- name: TouchCredential :exec
UPDATE credentials SET last_used_at = statement_timestamp() WHERE id = $1;

-- name: InsertDeadLetter :exec
INSERT INTO queue_dead_letters (stream, message_id, consumer_group, raw_payload, reason, delivery_count)
VALUES ($1, $2, $3, $4, $5, $6)
ON CONFLICT (stream, consumer_group, message_id) DO NOTHING;

-- name: DBNow :one
SELECT statement_timestamp()::timestamptz AS now;
