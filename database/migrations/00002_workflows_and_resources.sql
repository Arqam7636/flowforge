-- +goose Up
-- Workflow definitions, immutable versions, credentials, triggers and API idempotency.
-- Ownership: control plane writes definitions; the engine reads versions/credentials and
-- owns schedule firing state (next_fire_at, last_fire_at, scheduled_occurrences).

CREATE TABLE workflows (
    id             uuid        PRIMARY KEY DEFAULT uuidv7(),
    workspace_id   uuid        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name           text        NOT NULL,
    description    text        NOT NULL DEFAULT '',
    status         text        NOT NULL DEFAULT 'active',
    latest_version integer,
    created_by     uuid        REFERENCES users (id) ON DELETE SET NULL,
    created_at     timestamptz NOT NULL DEFAULT now(),
    updated_at     timestamptz NOT NULL DEFAULT now(),
    archived_at    timestamptz,
    CONSTRAINT workflows_name_len CHECK (length(btrim(name)) BETWEEN 1 AND 120),
    CONSTRAINT workflows_description_len CHECK (length(description) <= 2000),
    CONSTRAINT workflows_status CHECK (status IN ('active', 'archived')),
    CONSTRAINT workflows_archive_consistency CHECK ((status = 'archived') = (archived_at IS NOT NULL)),
    -- Composite key target so child tables can enforce same-workspace references.
    CONSTRAINT workflows_workspace_id_key UNIQUE (workspace_id, id)
);
CREATE INDEX workflows_workspace_updated_idx ON workflows (workspace_id, status, updated_at DESC, id DESC);

-- One mutable draft per workflow. `revision` implements optimistic concurrency control:
-- writers must present the revision they read; the update is conditional on it.
CREATE TABLE workflow_drafts (
    workflow_id  uuid        PRIMARY KEY,
    workspace_id uuid        NOT NULL,
    definition   jsonb       NOT NULL,
    presentation jsonb       NOT NULL DEFAULT '{}'::jsonb,
    revision     integer     NOT NULL DEFAULT 1,
    updated_by   uuid        REFERENCES users (id) ON DELETE SET NULL,
    updated_at   timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (workspace_id, workflow_id) REFERENCES workflows (workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT workflow_drafts_revision_positive CHECK (revision >= 1),
    CONSTRAINT workflow_drafts_definition_size CHECK (pg_column_size(definition) <= 1048576),
    CONSTRAINT workflow_drafts_presentation_size CHECK (pg_column_size(presentation) <= 262144)
);

CREATE TABLE workflow_versions (
    id              uuid        PRIMARY KEY DEFAULT uuidv7(),
    workspace_id    uuid        NOT NULL,
    workflow_id     uuid        NOT NULL,
    version         integer     NOT NULL,
    schema_version  integer     NOT NULL,
    definition      jsonb       NOT NULL,
    definition_hash text        NOT NULL,
    presentation    jsonb       NOT NULL DEFAULT '{}'::jsonb,
    source_revision integer     NOT NULL,
    published_by    uuid        REFERENCES users (id) ON DELETE SET NULL,
    published_at    timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (workspace_id, workflow_id) REFERENCES workflows (workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT workflow_versions_version_positive CHECK (version >= 1),
    CONSTRAINT workflow_versions_hash_format CHECK (definition_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT workflow_versions_definition_size CHECK (pg_column_size(definition) <= 1048576),
    CONSTRAINT workflow_versions_workflow_version_key UNIQUE (workflow_id, version),
    CONSTRAINT workflow_versions_workspace_id_key UNIQUE (workspace_id, id)
);

-- Published versions are immutable. This trigger is defense in depth beneath the
-- application rule: no code path issues UPDATE on this table.
-- +goose StatementBegin
CREATE FUNCTION workflow_versions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'workflow_versions rows are immutable (id=%)', OLD.id
        USING ERRCODE = 'integrity_constraint_violation';
END;
$$;
-- +goose StatementEnd
CREATE TRIGGER workflow_versions_no_update BEFORE UPDATE ON workflow_versions
    FOR EACH ROW EXECUTE FUNCTION workflow_versions_immutable();

-- Credentials: AES-256-GCM ciphertext with a versioned key id. The associated data binds
-- ciphertext to (workspace_id, credential id, type, version) so a row cannot be swapped
-- into another workspace or credential and still decrypt.
CREATE TABLE credentials (
    id           uuid        PRIMARY KEY DEFAULT uuidv7(),
    workspace_id uuid        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name         text        NOT NULL,
    type         text        NOT NULL,
    version      integer     NOT NULL DEFAULT 1,
    key_id       text        NOT NULL,
    nonce        bytea       NOT NULL,
    ciphertext   bytea       NOT NULL,
    created_by   uuid        REFERENCES users (id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    revoked_at   timestamptz,
    CONSTRAINT credentials_name_len CHECK (length(btrim(name)) BETWEEN 1 AND 100),
    CONSTRAINT credentials_type CHECK (type IN ('http_bearer', 'api_key', 'http_basic', 'smtp')),
    CONSTRAINT credentials_nonce_len CHECK (octet_length(nonce) = 12),
    CONSTRAINT credentials_ciphertext_len CHECK (octet_length(ciphertext) BETWEEN 17 AND 16384),
    CONSTRAINT credentials_key_id_format CHECK (key_id ~ '^[A-Za-z0-9_-]{1,32}$'),
    CONSTRAINT credentials_workspace_id_key UNIQUE (workspace_id, id)
);
CREATE UNIQUE INDEX credentials_active_name_key ON credentials (workspace_id, lower(name)) WHERE revoked_at IS NULL;

-- One schedule per workflow, derived from the schedule_trigger node of the latest published
-- version. The API writes cron/timezone/enabled and bumps `config_version`; the scheduler
-- owns next_fire_at/last_fire_at and recomputes next_fire_at when it sees NULL.
CREATE TABLE workflow_schedules (
    id                uuid        PRIMARY KEY DEFAULT uuidv7(),
    workspace_id      uuid        NOT NULL,
    workflow_id       uuid        NOT NULL,
    cron_expression   text        NOT NULL,
    timezone          text        NOT NULL,
    missed_run_policy text        NOT NULL DEFAULT 'catch_up_one',
    enabled           boolean     NOT NULL DEFAULT true,
    config_version    integer     NOT NULL DEFAULT 1,
    next_fire_at      timestamptz,
    last_fire_at      timestamptz,
    last_execution_id uuid,
    last_error        text,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (workspace_id, workflow_id) REFERENCES workflows (workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT workflow_schedules_workflow_key UNIQUE (workflow_id),
    CONSTRAINT workflow_schedules_missed_policy CHECK (missed_run_policy IN ('skip', 'catch_up_one')),
    CONSTRAINT workflow_schedules_cron_len CHECK (length(cron_expression) BETWEEN 9 AND 120),
    CONSTRAINT workflow_schedules_tz_len CHECK (length(timezone) BETWEEN 1 AND 64)
);
CREATE INDEX workflow_schedules_due_idx ON workflow_schedules (next_fire_at) WHERE enabled;
CREATE INDEX workflow_schedules_unplanned_idx ON workflow_schedules (id) WHERE enabled AND next_fire_at IS NULL;
CREATE INDEX workflow_schedules_workspace_idx ON workflow_schedules (workspace_id);

-- The unique key on (schedule_id, fire_at) is what makes multiple scheduler replicas safe:
-- only one transaction can claim a given occurrence.
CREATE TABLE scheduled_occurrences (
    schedule_id  uuid        NOT NULL REFERENCES workflow_schedules (id) ON DELETE CASCADE,
    fire_at      timestamptz NOT NULL,
    execution_id uuid,
    outcome      text        NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (schedule_id, fire_at),
    CONSTRAINT scheduled_occurrences_outcome CHECK (outcome IN ('started', 'skipped_no_version', 'skipped_missed'))
);

CREATE TABLE webhook_endpoints (
    id                uuid        PRIMARY KEY DEFAULT uuidv7(),
    workspace_id      uuid        NOT NULL,
    workflow_id       uuid        NOT NULL,
    enabled           boolean     NOT NULL DEFAULT true,
    secret_key_id     text        NOT NULL,
    secret_nonce      bytea       NOT NULL,
    secret_ciphertext bytea       NOT NULL,
    secret_version    integer     NOT NULL DEFAULT 1,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    last_received_at  timestamptz,
    FOREIGN KEY (workspace_id, workflow_id) REFERENCES workflows (workspace_id, id) ON DELETE CASCADE,
    CONSTRAINT webhook_endpoints_workflow_key UNIQUE (workflow_id),
    CONSTRAINT webhook_endpoints_nonce_len CHECK (octet_length(secret_nonce) = 12)
);

-- Replay protection: a signed delivery (identified by its signature, or by the sender's
-- Idempotency-Key when provided) is accepted at most once within the retention window.
CREATE TABLE webhook_deliveries (
    endpoint_id  uuid        NOT NULL REFERENCES webhook_endpoints (id) ON DELETE CASCADE,
    delivery_key text        NOT NULL,
    execution_id uuid,
    received_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (endpoint_id, delivery_key),
    CONSTRAINT webhook_deliveries_key_len CHECK (length(delivery_key) BETWEEN 1 AND 200)
);
CREATE INDEX webhook_deliveries_received_idx ON webhook_deliveries (received_at);

-- API idempotency (Idempotency-Key header), scoped to workspace + operation scope.
CREATE TABLE idempotency_records (
    workspace_id        uuid        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    scope               text        NOT NULL,
    idempotency_key     text        NOT NULL,
    request_fingerprint text        NOT NULL,
    response_status     integer     NOT NULL,
    response_body       jsonb       NOT NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    expires_at          timestamptz NOT NULL,
    PRIMARY KEY (workspace_id, scope, idempotency_key),
    CONSTRAINT idempotency_records_key_len CHECK (length(idempotency_key) BETWEEN 1 AND 255),
    CONSTRAINT idempotency_records_fingerprint CHECK (request_fingerprint ~ '^[0-9a-f]{64}$')
);
CREATE INDEX idempotency_records_expiry_idx ON idempotency_records (expires_at);

-- +goose Down
DROP TABLE idempotency_records;
DROP TABLE webhook_deliveries;
DROP TABLE webhook_endpoints;
DROP TABLE scheduled_occurrences;
DROP TABLE workflow_schedules;
DROP TABLE credentials;
DROP TRIGGER workflow_versions_no_update ON workflow_versions;
DROP FUNCTION workflow_versions_immutable();
DROP TABLE workflow_versions;
DROP TABLE workflow_drafts;
DROP TABLE workflows;
