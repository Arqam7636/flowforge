-- +goose Up
-- Identity, sessions, workspaces, membership, invitations and audit history.
-- Ownership: control plane (apps/api) is the only writer of every table in this file.

CREATE TABLE users (
    id                  uuid        PRIMARY KEY DEFAULT uuidv7(),
    email               text        NOT NULL,
    display_name        text        NOT NULL,
    password_hash       text        NOT NULL,
    password_changed_at timestamptz NOT NULL DEFAULT now(),
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT users_email_normalized CHECK (email = lower(btrim(email)) AND length(email) BETWEEN 3 AND 320),
    CONSTRAINT users_display_name_len CHECK (length(btrim(display_name)) BETWEEN 1 AND 100)
);
CREATE UNIQUE INDEX users_email_key ON users (email);

-- Session tokens are random 256-bit values held only by the browser cookie.
-- The database stores SHA-256(token) so a database read does not yield usable sessions.
CREATE TABLE sessions (
    id                uuid        PRIMARY KEY DEFAULT uuidv7(),
    token_hash        bytea       NOT NULL,
    user_id           uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at        timestamptz NOT NULL DEFAULT now(),
    last_seen_at      timestamptz NOT NULL DEFAULT now(),
    idle_expires_at   timestamptz NOT NULL,
    absolute_expires_at timestamptz NOT NULL,
    revoked_at        timestamptz,
    revoked_reason    text,
    ip_address        inet,
    user_agent        text,
    CONSTRAINT sessions_token_hash_len CHECK (octet_length(token_hash) = 32),
    CONSTRAINT sessions_user_agent_len CHECK (user_agent IS NULL OR length(user_agent) <= 512),
    CONSTRAINT sessions_expiry_order CHECK (idle_expires_at <= absolute_expires_at)
);
CREATE UNIQUE INDEX sessions_token_hash_key ON sessions (token_hash);
CREATE INDEX sessions_user_active_idx ON sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX sessions_absolute_expiry_idx ON sessions (absolute_expires_at);

CREATE TABLE password_reset_tokens (
    id          uuid        PRIMARY KEY DEFAULT uuidv7(),
    user_id     uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    token_hash  bytea       NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    expires_at  timestamptz NOT NULL,
    used_at     timestamptz,
    CONSTRAINT password_reset_tokens_hash_len CHECK (octet_length(token_hash) = 32),
    CONSTRAINT password_reset_tokens_expiry CHECK (expires_at > created_at)
);
CREATE UNIQUE INDEX password_reset_tokens_hash_key ON password_reset_tokens (token_hash);
CREATE INDEX password_reset_tokens_user_idx ON password_reset_tokens (user_id, created_at DESC);

CREATE TABLE workspaces (
    id                        uuid        PRIMARY KEY DEFAULT uuidv7(),
    name                      text        NOT NULL,
    slug                      text        NOT NULL,
    -- Distributed execution limit enforced by the orchestrator when starting executions.
    max_concurrent_executions integer     NOT NULL DEFAULT 20,
    is_demo                   boolean     NOT NULL DEFAULT false,
    created_at                timestamptz NOT NULL DEFAULT now(),
    updated_at                timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT workspaces_name_len CHECK (length(btrim(name)) BETWEEN 1 AND 100),
    CONSTRAINT workspaces_slug_format CHECK (slug ~ '^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$'),
    CONSTRAINT workspaces_concurrency_range CHECK (max_concurrent_executions BETWEEN 1 AND 10000)
);
CREATE UNIQUE INDEX workspaces_slug_key ON workspaces (slug);

CREATE TABLE workspace_members (
    workspace_id uuid        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id      uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role         text        NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, user_id),
    CONSTRAINT workspace_members_role CHECK (role IN ('owner', 'admin', 'developer', 'viewer'))
);
-- Exactly one owner per workspace. Ownership transfer demotes the old owner before promoting
-- the new one inside a single transaction.
CREATE UNIQUE INDEX workspace_members_single_owner ON workspace_members (workspace_id) WHERE role = 'owner';
CREATE INDEX workspace_members_user_idx ON workspace_members (user_id);

CREATE TABLE workspace_invitations (
    id           uuid        PRIMARY KEY DEFAULT uuidv7(),
    workspace_id uuid        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    email        text        NOT NULL,
    role         text        NOT NULL,
    token_hash   bytea       NOT NULL,
    invited_by   uuid        REFERENCES users (id) ON DELETE SET NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    expires_at   timestamptz NOT NULL,
    accepted_at  timestamptz,
    accepted_by  uuid        REFERENCES users (id) ON DELETE SET NULL,
    revoked_at   timestamptz,
    CONSTRAINT workspace_invitations_role CHECK (role IN ('admin', 'developer', 'viewer')),
    CONSTRAINT workspace_invitations_email_normalized CHECK (email = lower(btrim(email))),
    CONSTRAINT workspace_invitations_hash_len CHECK (octet_length(token_hash) = 32),
    CONSTRAINT workspace_invitations_single_outcome CHECK (accepted_at IS NULL OR revoked_at IS NULL)
);
CREATE UNIQUE INDEX workspace_invitations_token_key ON workspace_invitations (token_hash);
CREATE UNIQUE INDEX workspace_invitations_open_key ON workspace_invitations (workspace_id, email)
    WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE TABLE audit_logs (
    id            uuid        PRIMARY KEY DEFAULT uuidv7(),
    workspace_id  uuid        REFERENCES workspaces (id) ON DELETE CASCADE,
    actor_type    text        NOT NULL,
    actor_user_id uuid        REFERENCES users (id) ON DELETE SET NULL,
    action        text        NOT NULL,
    target_type   text,
    target_id     text,
    metadata      jsonb       NOT NULL DEFAULT '{}'::jsonb,
    ip_address    inet,
    request_id    text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT audit_logs_actor_type CHECK (actor_type IN ('user', 'system', 'webhook', 'schedule')),
    CONSTRAINT audit_logs_action_format CHECK (action ~ '^[a-z_]+(\.[a-z_]+)+$'),
    CONSTRAINT audit_logs_metadata_size CHECK (pg_column_size(metadata) <= 8192)
);
-- Cursor pagination: (created_at DESC, id DESC) within a workspace.
CREATE INDEX audit_logs_workspace_cursor_idx ON audit_logs (workspace_id, created_at DESC, id DESC);
CREATE INDEX audit_logs_created_idx ON audit_logs (created_at);

-- +goose Down
DROP TABLE audit_logs;
DROP TABLE workspace_invitations;
DROP TABLE workspace_members;
DROP TABLE workspaces;
DROP TABLE password_reset_tokens;
DROP TABLE sessions;
DROP TABLE users;
