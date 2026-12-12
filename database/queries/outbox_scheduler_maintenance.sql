-- Outbox relay, scheduler, retention and operational statistics.

-- Claim a batch with a short transaction. Claimed rows are invisible to other relays until
-- claimed_until passes; a relay that crashes after publishing but before marking simply lets
-- the claim expire, and the batch is republished (duplicates are expected and harmless).
-- name: ClaimOutboxBatch :many
UPDATE outbox_events o
SET claimed_by = sqlc.arg(relay_id),
    claimed_until = statement_timestamp() + make_interval(secs => sqlc.arg(claim_seconds)::double precision),
    publish_attempts = o.publish_attempts + 1
WHERE o.id IN (
    SELECT c.id FROM outbox_events c
    WHERE c.published_at IS NULL AND c.available_at <= statement_timestamp()
      AND (c.claimed_until IS NULL OR c.claimed_until < statement_timestamp())
    ORDER BY c.id
    LIMIT sqlc.arg(batch_size)
    FOR UPDATE SKIP LOCKED
)
RETURNING o.id, o.topic, o.execution_id, o.payload, o.publish_attempts;

-- name: MarkOutboxPublished :exec
UPDATE outbox_events
SET published_at = statement_timestamp(), claimed_by = NULL, claimed_until = NULL, last_error = NULL
WHERE id = ANY(sqlc.arg(ids)::bigint[]) AND claimed_by = sqlc.arg(relay_id);

-- name: MarkOutboxFailed :exec
UPDATE outbox_events
SET claimed_by = NULL, claimed_until = NULL, last_error = sqlc.arg(last_error),
    available_at = statement_timestamp() + make_interval(secs => sqlc.arg(backoff_seconds)::double precision)
WHERE id = ANY(sqlc.arg(ids)::bigint[]) AND claimed_by = sqlc.arg(relay_id);

-- name: OutboxStats :one
SELECT count(*)::bigint AS backlog,
       coalesce(extract(epoch FROM statement_timestamp() - min(created_at)), 0)::double precision AS oldest_age_seconds
FROM outbox_events
WHERE published_at IS NULL;

-- ---- Scheduler ------------------------------------------------------------------------

-- Schedules whose plan failed keep last_error set and are not retried until the API changes
-- them (which bumps config_version and clears last_error).
-- name: ListUnplannedSchedules :many
SELECT id, cron_expression, timezone, config_version
FROM workflow_schedules
WHERE enabled AND next_fire_at IS NULL AND last_error IS NULL
ORDER BY id
LIMIT $1;

-- name: PlanSchedule :execrows
UPDATE workflow_schedules
SET next_fire_at = sqlc.narg(next_fire_at), last_error = sqlc.narg(last_error), updated_at = statement_timestamp()
WHERE id = sqlc.arg(id) AND config_version = sqlc.arg(config_version) AND next_fire_at IS NULL;

-- name: ClaimDueSchedules :many
SELECT id, workspace_id, workflow_id, cron_expression, timezone, missed_run_policy, next_fire_at, config_version
FROM workflow_schedules
WHERE enabled AND next_fire_at <= statement_timestamp()
ORDER BY next_fire_at
LIMIT $1
FOR UPDATE SKIP LOCKED;

-- name: InsertScheduledOccurrence :execrows
INSERT INTO scheduled_occurrences (schedule_id, fire_at, outcome)
VALUES ($1, $2, $3)
ON CONFLICT (schedule_id, fire_at) DO NOTHING;

-- name: SetOccurrenceExecution :exec
UPDATE scheduled_occurrences SET execution_id = $3 WHERE schedule_id = $1 AND fire_at = $2;

-- name: CompleteScheduleFire :exec
UPDATE workflow_schedules
SET next_fire_at = sqlc.narg(next_fire_at), last_fire_at = sqlc.narg(last_fire_at),
    last_execution_id = coalesce(sqlc.narg(last_execution_id), last_execution_id),
    last_error = sqlc.narg(last_error), updated_at = statement_timestamp()
WHERE id = sqlc.arg(id);

-- name: GetLatestPublishedVersion :one
SELECT v.id, v.version, w.status
FROM workflows w
JOIN workflow_versions v ON v.workflow_id = w.id AND v.workspace_id = w.workspace_id AND v.version = w.latest_version
WHERE w.id = $1 AND w.workspace_id = $2;

-- name: InsertExecution :one
INSERT INTO executions (workspace_id, workflow_id, workflow_version_id, workflow_version, status, trigger_type,
                        trigger_input, schedule_id, scheduled_for, queue_expires_at, event_seq, trace_parent)
VALUES ($1, $2, $3, $4, 'QUEUED', $5, $6, $7, $8,
        statement_timestamp() + make_interval(secs => sqlc.arg(queue_wait_seconds)::double precision), 1, $9)
RETURNING id;

-- name: InsertAuditLog :exec
INSERT INTO audit_logs (workspace_id, actor_type, actor_user_id, action, target_type, target_id, metadata)
VALUES ($1, $2, $3, $4, $5, $6, $7);

-- ---- Retention (bounded batches; never touches non-terminal executions) ----------------

-- name: DeleteExpiredExecutions :execrows
DELETE FROM executions
WHERE id IN (
    SELECT id FROM executions
    WHERE finished_at IS NOT NULL
      AND status IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT')
      AND finished_at < statement_timestamp() - make_interval(secs => sqlc.arg(age_seconds)::double precision)
    ORDER BY finished_at
    LIMIT sqlc.arg(batch_size)
);

-- name: DeletePublishedOutbox :execrows
DELETE FROM outbox_events
WHERE id IN (
    SELECT id FROM outbox_events
    WHERE published_at IS NOT NULL
      AND published_at < statement_timestamp() - make_interval(secs => sqlc.arg(age_seconds)::double precision)
    ORDER BY published_at
    LIMIT sqlc.arg(batch_size)
);

-- name: DeleteExpiredWebhookDeliveries :execrows
DELETE FROM webhook_deliveries
WHERE (endpoint_id, delivery_key) IN (
    SELECT endpoint_id, delivery_key FROM webhook_deliveries
    WHERE received_at < statement_timestamp() - make_interval(secs => sqlc.arg(age_seconds)::double precision)
    LIMIT sqlc.arg(batch_size)
);

-- name: DeleteExpiredIdempotencyRecords :execrows
DELETE FROM idempotency_records
WHERE (workspace_id, scope, idempotency_key) IN (
    SELECT workspace_id, scope, idempotency_key FROM idempotency_records
    WHERE expires_at < statement_timestamp()
    LIMIT $1
);

-- name: DeleteExpiredAuditLogs :execrows
DELETE FROM audit_logs
WHERE id IN (
    SELECT id FROM audit_logs
    WHERE created_at < statement_timestamp() - make_interval(days => sqlc.arg(retention_days)::int)
    ORDER BY created_at
    LIMIT sqlc.arg(batch_size)
);

-- name: DeleteExpiredSessions :execrows
DELETE FROM sessions
WHERE id IN (
    SELECT id FROM sessions
    WHERE absolute_expires_at < statement_timestamp() - make_interval(days => sqlc.arg(retention_days)::int)
       OR revoked_at < statement_timestamp() - make_interval(days => sqlc.arg(retention_days)::int)
    LIMIT sqlc.arg(batch_size)
);

-- name: DeleteExpiredPasswordResetTokens :execrows
DELETE FROM password_reset_tokens
WHERE id IN (
    SELECT id FROM password_reset_tokens
    WHERE created_at < statement_timestamp() - make_interval(days => sqlc.arg(retention_days)::int)
    LIMIT sqlc.arg(batch_size)
);

-- name: DeleteFinishedInvitations :execrows
DELETE FROM workspace_invitations
WHERE id IN (
    SELECT id FROM workspace_invitations
    WHERE coalesce(accepted_at, revoked_at, expires_at) < statement_timestamp() - make_interval(days => sqlc.arg(retention_days)::int)
    LIMIT sqlc.arg(batch_size)
);

-- name: DeleteOldScheduledOccurrences :execrows
DELETE FROM scheduled_occurrences
WHERE (schedule_id, fire_at) IN (
    SELECT schedule_id, fire_at FROM scheduled_occurrences
    WHERE fire_at < statement_timestamp() - make_interval(secs => sqlc.arg(age_seconds)::double precision)
    LIMIT sqlc.arg(batch_size)
);

-- name: DeleteOldDeadLetters :execrows
DELETE FROM queue_dead_letters
WHERE id IN (
    SELECT id FROM queue_dead_letters
    WHERE created_at < statement_timestamp() - make_interval(days => sqlc.arg(retention_days)::int)
    LIMIT sqlc.arg(batch_size)
);

-- ---- Operational statistics ------------------------------------------------------------

-- name: ExecutionStatusCounts :many
SELECT status, count(*)::bigint AS count
FROM executions
WHERE status IN ('QUEUED', 'RUNNING', 'CANCELLING')
GROUP BY status;

-- name: OldestReadyNodeAge :one
SELECT coalesce(extract(epoch FROM statement_timestamp() - min(ready_at)), 0)::double precision AS age_seconds,
       count(*)::bigint AS ready_count
FROM node_executions
WHERE state = 'READY';

-- name: SchedulerLag :one
SELECT coalesce(extract(epoch FROM statement_timestamp() - min(next_fire_at)), 0)::double precision AS lag_seconds
FROM workflow_schedules
WHERE enabled AND next_fire_at <= statement_timestamp();
