-- +goose Up
-- Durable execution state. See docs/architecture/execution-semantics.md for the state
-- machines encoded below and for which component may perform which transition.
--
-- Write ownership:
--   control plane: INSERT executions (+ first event + outbox) and cancellation requests.
--   orchestrator:  every other execution/node/edge transition, outbox publication state.
--   worker:        RUNNING claims, lease renewal and attempt results (fenced).

CREATE TABLE executions (
    id                    uuid        PRIMARY KEY DEFAULT uuidv7(),
    workspace_id          uuid        NOT NULL,
    workflow_id           uuid        NOT NULL,
    workflow_version_id   uuid        NOT NULL,
    workflow_version      integer     NOT NULL,
    status                text        NOT NULL DEFAULT 'QUEUED',
    trigger_type          text        NOT NULL,
    trigger_input         jsonb       NOT NULL DEFAULT '{}'::jsonb,
    rerun_of_execution_id uuid        REFERENCES executions (id) ON DELETE SET NULL,
    schedule_id           uuid        REFERENCES workflow_schedules (id) ON DELETE SET NULL,
    scheduled_for         timestamptz,
    created_by            uuid        REFERENCES users (id) ON DELETE SET NULL,
    created_at            timestamptz NOT NULL DEFAULT now(),
    queue_expires_at      timestamptz NOT NULL,
    started_at            timestamptz,
    deadline_at           timestamptz,
    finished_at           timestamptz,
    -- Set once by whichever stop condition wins first (user cancel, fail-fast, deadline).
    -- While set and the execution is non-terminal, no new normal work may be scheduled.
    stop_reason           text,
    cancel_requested_at   timestamptz,
    cancel_requested_by   uuid        REFERENCES users (id) ON DELETE SET NULL,
    error                 jsonb,
    event_seq             bigint      NOT NULL DEFAULT 0,
    last_progress_at      timestamptz NOT NULL DEFAULT now(),
    trace_parent          text,
    updated_at            timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (workspace_id, workflow_id) REFERENCES workflows (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, workflow_version_id) REFERENCES workflow_versions (workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT executions_status CHECK (status IN ('QUEUED', 'RUNNING', 'CANCELLING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT')),
    CONSTRAINT executions_trigger_type CHECK (trigger_type IN ('manual', 'webhook', 'schedule')),
    CONSTRAINT executions_stop_reason CHECK (stop_reason IS NULL OR stop_reason IN ('CANCELLED', 'FAILED', 'TIMED_OUT')),
    CONSTRAINT executions_trigger_input_size CHECK (pg_column_size(trigger_input) <= 1048576),
    CONSTRAINT executions_error_size CHECK (error IS NULL OR pg_column_size(error) <= 16384),
    CONSTRAINT executions_cancelling_has_reason CHECK (status <> 'CANCELLING' OR stop_reason = 'CANCELLED'),
    CONSTRAINT executions_terminal_finished CHECK ((status IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT')) = (finished_at IS NOT NULL)),
    CONSTRAINT executions_workspace_id_key UNIQUE (workspace_id, id)
);
-- Cursor pagination for execution history (ids are UUIDv7, so id order follows creation).
CREATE INDEX executions_workspace_cursor_idx ON executions (workspace_id, created_at DESC, id DESC);
CREATE INDEX executions_workflow_cursor_idx ON executions (workspace_id, workflow_id, created_at DESC, id DESC);
CREATE INDEX executions_workspace_status_idx ON executions (workspace_id, status, created_at DESC);
-- Engine scans only touch non-terminal rows; partial indexes keep them small.
CREATE INDEX executions_active_idx ON executions (status, last_progress_at) WHERE status IN ('QUEUED', 'RUNNING', 'CANCELLING');
CREATE INDEX executions_deadline_idx ON executions (deadline_at) WHERE status IN ('RUNNING', 'CANCELLING');
CREATE INDEX executions_queue_expiry_idx ON executions (queue_expires_at) WHERE status = 'QUEUED';
CREATE INDEX executions_finished_idx ON executions (finished_at) WHERE finished_at IS NOT NULL;

CREATE TABLE node_executions (
    id               uuid        PRIMARY KEY DEFAULT uuidv7(),
    execution_id     uuid        NOT NULL,
    workspace_id     uuid        NOT NULL,
    node_id          text        NOT NULL,
    node_type        text        NOT NULL,
    type_version     integer     NOT NULL,
    state            text        NOT NULL DEFAULT 'PENDING',
    -- Number of attempts started so far (0 before the first claim).
    attempt          integer     NOT NULL DEFAULT 0,
    max_attempts     integer     NOT NULL DEFAULT 1,
    ready_at         timestamptz,
    dispatched_at    timestamptz,
    next_attempt_at  timestamptz,
    started_at       timestamptz,
    finished_at      timestamptz,
    -- Lease + fencing. The lease lives on the node row (1:1 with its active attempt) so that
    -- claim, renewal and the final result are single-row compare-and-set operations.
    lease_owner      text,
    lease_expires_at timestamptz,
    fencing_token    bigint      NOT NULL DEFAULT 0,
    output           jsonb,
    error            jsonb,
    -- Set when the orchestrator has resolved this node's outgoing edges.
    propagated_at    timestamptz,
    updated_at       timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (workspace_id, execution_id) REFERENCES executions (workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT node_executions_execution_node_key UNIQUE (execution_id, node_id),
    CONSTRAINT node_executions_state CHECK (state IN ('PENDING', 'READY', 'RUNNING', 'RETRY_WAIT', 'WAITING', 'SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED', 'TIMED_OUT', 'OUTCOME_UNKNOWN')),
    CONSTRAINT node_executions_attempts CHECK (attempt >= 0 AND max_attempts BETWEEN 1 AND 10 AND attempt <= max_attempts),
    CONSTRAINT node_executions_running_lease CHECK (state <> 'RUNNING' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)),
    CONSTRAINT node_executions_wait_time CHECK (state NOT IN ('RETRY_WAIT', 'WAITING') OR next_attempt_at IS NOT NULL),
    CONSTRAINT node_executions_output_size CHECK (output IS NULL OR pg_column_size(output) <= 1048576),
    CONSTRAINT node_executions_error_size CHECK (error IS NULL OR pg_column_size(error) <= 16384)
);
CREATE INDEX node_executions_execution_idx ON node_executions (execution_id);
CREATE INDEX node_executions_timers_idx ON node_executions (next_attempt_at) WHERE state IN ('RETRY_WAIT', 'WAITING');
CREATE INDEX node_executions_leases_idx ON node_executions (lease_expires_at) WHERE state = 'RUNNING';
CREATE INDEX node_executions_ready_idx ON node_executions (dispatched_at) WHERE state = 'READY';
-- Per-workspace running-node limit is counted inside the worker's claim transaction.
CREATE INDEX node_executions_workspace_running_idx ON node_executions (workspace_id) WHERE state = 'RUNNING';
CREATE INDEX node_executions_unpropagated_idx ON node_executions (execution_id)
    WHERE propagated_at IS NULL AND state IN ('SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED', 'TIMED_OUT', 'OUTCOME_UNKNOWN');

CREATE TABLE node_attempts (
    id                uuid        PRIMARY KEY DEFAULT uuidv7(),
    node_execution_id uuid        NOT NULL REFERENCES node_executions (id) ON DELETE CASCADE,
    execution_id      uuid        NOT NULL REFERENCES executions (id) ON DELETE CASCADE,
    node_id           text        NOT NULL,
    attempt           integer     NOT NULL,
    fencing_token     bigint      NOT NULL,
    worker_id         text        NOT NULL,
    status            text        NOT NULL DEFAULT 'RUNNING',
    error_class       text,
    error             jsonb,
    output_bytes      integer,
    started_at        timestamptz NOT NULL DEFAULT now(),
    finished_at       timestamptz,
    CONSTRAINT node_attempts_node_attempt_key UNIQUE (node_execution_id, attempt),
    CONSTRAINT node_attempts_status CHECK (status IN ('RUNNING', 'SUCCEEDED', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'OUTCOME_UNKNOWN', 'ABANDONED')),
    CONSTRAINT node_attempts_error_class CHECK (error_class IS NULL OR error_class IN ('retryable', 'permanent', 'ambiguous', 'cancelled')),
    CONSTRAINT node_attempts_finished CHECK ((status = 'RUNNING') = (finished_at IS NULL)),
    CONSTRAINT node_attempts_error_size CHECK (error IS NULL OR pg_column_size(error) <= 16384)
);
CREATE INDEX node_attempts_execution_idx ON node_attempts (execution_id, node_id, attempt);
-- Rate limiting of side-effecting nodes counts recent attempts.
CREATE INDEX node_attempts_started_idx ON node_attempts (started_at);

CREATE TABLE execution_edges (
    execution_id   uuid NOT NULL REFERENCES executions (id) ON DELETE CASCADE,
    edge_id        text NOT NULL,
    source_node_id text NOT NULL,
    source_handle  text NOT NULL,
    target_node_id text NOT NULL,
    state          text NOT NULL DEFAULT 'UNRESOLVED',
    PRIMARY KEY (execution_id, edge_id),
    CONSTRAINT execution_edges_state CHECK (state IN ('UNRESOLVED', 'ACTIVE', 'INACTIVE'))
);
CREATE INDEX execution_edges_target_idx ON execution_edges (execution_id, target_node_id);

-- Durable, per-execution ordered event log. `seq` is allocated from executions.event_seq
-- while the execution row is locked, so it is gap-free and monotonic per execution.
CREATE TABLE execution_events (
    execution_id uuid        NOT NULL REFERENCES executions (id) ON DELETE CASCADE,
    seq          bigint      NOT NULL,
    workspace_id uuid        NOT NULL,
    type         text        NOT NULL,
    node_id      text,
    attempt      integer,
    payload      jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (execution_id, seq),
    CONSTRAINT execution_events_seq_positive CHECK (seq >= 1),
    CONSTRAINT execution_events_type_format CHECK (type ~ '^[a-z]+\.[a-z_]+$'),
    CONSTRAINT execution_events_payload_size CHECK (pg_column_size(payload) <= 16384)
);

-- Transactional outbox. Rows are inserted in the same transaction as the state change that
-- requires asynchronous work and are relayed to Redis Streams by the orchestrator.
CREATE TABLE outbox_events (
    id                bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    topic             text        NOT NULL,
    execution_id      uuid,
    payload           jsonb       NOT NULL,
    created_at        timestamptz NOT NULL DEFAULT now(),
    available_at      timestamptz NOT NULL DEFAULT now(),
    claimed_by        text,
    claimed_until     timestamptz,
    published_at      timestamptz,
    publish_attempts  integer     NOT NULL DEFAULT 0,
    last_error        text,
    CONSTRAINT outbox_events_topic CHECK (topic IN ('execution.start', 'execution.advance', 'execution.cancel', 'node.dispatch')),
    CONSTRAINT outbox_events_payload_size CHECK (pg_column_size(payload) <= 4096)
);
CREATE INDEX outbox_events_pending_idx ON outbox_events (available_at, id) WHERE published_at IS NULL;
CREATE INDEX outbox_events_published_idx ON outbox_events (published_at) WHERE published_at IS NOT NULL;

-- Wake the relay promptly instead of relying only on its polling interval. NOTIFY is
-- delivered on commit, so the relay never observes uncommitted rows.
-- +goose StatementBegin
CREATE FUNCTION outbox_events_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('flowforge_outbox', '');
    RETURN NULL;
END;
$$;
-- +goose StatementEnd
CREATE TRIGGER outbox_events_after_insert AFTER INSERT ON outbox_events
    FOR EACH STATEMENT EXECUTE FUNCTION outbox_events_notify();

-- Poison messages and messages that exceeded their delivery budget.
CREATE TABLE queue_dead_letters (
    id             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    stream         text        NOT NULL,
    message_id     text        NOT NULL,
    consumer_group text        NOT NULL,
    raw_payload    text        NOT NULL,
    reason         text        NOT NULL,
    delivery_count integer     NOT NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT queue_dead_letters_payload_len CHECK (length(raw_payload) <= 8192),
    CONSTRAINT queue_dead_letters_stream_message_key UNIQUE (stream, consumer_group, message_id)
);

-- ---------------------------------------------------------------------------------------
-- State-machine guards (defense in depth). Application code performs conditional updates
-- (`WHERE state = $expected AND fencing_token = $token`); these triggers guarantee that even a
-- buggy or stale writer cannot move a row along an illegal edge or rewrite a terminal result.
-- ---------------------------------------------------------------------------------------

-- +goose StatementBegin
CREATE FUNCTION execution_status_transition_allowed(from_status text, to_status text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
    SELECT from_status = to_status OR (from_status, to_status) IN (
        ('QUEUED', 'RUNNING'), ('QUEUED', 'CANCELLED'), ('QUEUED', 'FAILED'), ('QUEUED', 'TIMED_OUT'),
        ('RUNNING', 'CANCELLING'), ('RUNNING', 'SUCCEEDED'), ('RUNNING', 'FAILED'), ('RUNNING', 'TIMED_OUT'),
        ('CANCELLING', 'CANCELLED')
    );
$$;

CREATE FUNCTION node_state_transition_allowed(from_state text, to_state text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
    SELECT from_state = to_state OR (from_state, to_state) IN (
        ('PENDING', 'READY'), ('PENDING', 'SUCCEEDED'), ('PENDING', 'SKIPPED'), ('PENDING', 'CANCELLED'),
        ('READY', 'RUNNING'), ('READY', 'WAITING'), ('READY', 'CANCELLED'), ('READY', 'FAILED'),
        ('RUNNING', 'SUCCEEDED'), ('RUNNING', 'FAILED'), ('RUNNING', 'RETRY_WAIT'), ('RUNNING', 'TIMED_OUT'),
        ('RUNNING', 'CANCELLED'), ('RUNNING', 'OUTCOME_UNKNOWN'),
        ('RETRY_WAIT', 'READY'), ('RETRY_WAIT', 'CANCELLED'),
        ('WAITING', 'SUCCEEDED'), ('WAITING', 'CANCELLED')
    );
$$;

CREATE FUNCTION executions_guard_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT execution_status_transition_allowed(OLD.status, NEW.status) THEN
        RAISE EXCEPTION 'illegal execution transition % -> % (id=%)', OLD.status, NEW.status, OLD.id
            USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.status IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT')
       AND (NEW.finished_at IS DISTINCT FROM OLD.finished_at OR NEW.error IS DISTINCT FROM OLD.error) THEN
        RAISE EXCEPTION 'terminal execution % cannot be rewritten', OLD.id USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.stop_reason IS NOT NULL AND NEW.stop_reason IS DISTINCT FROM OLD.stop_reason THEN
        RAISE EXCEPTION 'execution % stop_reason is write-once', OLD.id USING ERRCODE = 'check_violation';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;

CREATE FUNCTION node_executions_guard_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT node_state_transition_allowed(OLD.state, NEW.state) THEN
        RAISE EXCEPTION 'illegal node transition % -> % (node_execution=%)', OLD.state, NEW.state, OLD.id
            USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.state IN ('SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED', 'TIMED_OUT', 'OUTCOME_UNKNOWN')
       AND (NEW.output IS DISTINCT FROM OLD.output
            OR NEW.error IS DISTINCT FROM OLD.error
            OR NEW.finished_at IS DISTINCT FROM OLD.finished_at
            OR NEW.attempt IS DISTINCT FROM OLD.attempt) THEN
        RAISE EXCEPTION 'terminal node execution % cannot be rewritten', OLD.id USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.fencing_token < OLD.fencing_token THEN
        RAISE EXCEPTION 'fencing token for % cannot decrease', OLD.id USING ERRCODE = 'check_violation';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER executions_transition_guard BEFORE UPDATE ON executions
    FOR EACH ROW EXECUTE FUNCTION executions_guard_transition();
CREATE TRIGGER node_executions_transition_guard BEFORE UPDATE ON node_executions
    FOR EACH ROW EXECUTE FUNCTION node_executions_guard_transition();

-- +goose Down
DROP TRIGGER node_executions_transition_guard ON node_executions;
DROP TRIGGER executions_transition_guard ON executions;
DROP FUNCTION node_executions_guard_transition();
DROP FUNCTION executions_guard_transition();
DROP FUNCTION node_state_transition_allowed(text, text);
DROP FUNCTION execution_status_transition_allowed(text, text);
DROP TABLE queue_dead_letters;
DROP TRIGGER outbox_events_after_insert ON outbox_events;
DROP FUNCTION outbox_events_notify();
DROP TABLE outbox_events;
DROP TABLE execution_events;
DROP TABLE execution_edges;
DROP TABLE node_attempts;
DROP TABLE node_executions;
DROP TABLE executions;
