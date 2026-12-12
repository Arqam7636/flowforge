/**
 * Drizzle mirror of database/migrations. This file is NOT a schema authority: migrations are.
 * `test/integration/schema-drift.int.test.ts` compares every table/column/type/nullability
 * here against information_schema of a freshly migrated database and fails on any drift.
 * Never run drizzle-kit generate/push against this file.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  customType,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});
const inet = customType<{ data: string; driverData: string }>({
  dataType: () => 'inet',
});
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const uuidPk = () =>
  uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`);

export const users = pgTable('users', {
  id: uuidPk(),
  email: text('email').notNull(),
  displayName: text('display_name').notNull(),
  passwordHash: text('password_hash').notNull(),
  passwordChangedAt: ts('password_changed_at').notNull().defaultNow(),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const sessions = pgTable('sessions', {
  id: uuidPk(),
  tokenHash: bytea('token_hash').notNull(),
  userId: uuid('user_id').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  idleExpiresAt: ts('idle_expires_at').notNull(),
  absoluteExpiresAt: ts('absolute_expires_at').notNull(),
  revokedAt: ts('revoked_at'),
  revokedReason: text('revoked_reason'),
  ipAddress: inet('ip_address'),
  userAgent: text('user_agent'),
});

export const passwordResetTokens = pgTable('password_reset_tokens', {
  id: uuidPk(),
  userId: uuid('user_id').notNull(),
  tokenHash: bytea('token_hash').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
});

export const workspaces = pgTable('workspaces', {
  id: uuidPk(),
  name: text('name').notNull(),
  slug: text('slug').notNull(),
  maxConcurrentExecutions: integer('max_concurrent_executions').notNull().default(20),
  isDemo: boolean('is_demo').notNull().default(false),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const workspaceMembers = pgTable(
  'workspace_members',
  {
    workspaceId: uuid('workspace_id').notNull(),
    userId: uuid('user_id').notNull(),
    role: text('role').$type<'owner' | 'admin' | 'developer' | 'viewer'>().notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] })],
);

export const workspaceInvitations = pgTable('workspace_invitations', {
  id: uuidPk(),
  workspaceId: uuid('workspace_id').notNull(),
  email: text('email').notNull(),
  role: text('role').$type<'admin' | 'developer' | 'viewer'>().notNull(),
  tokenHash: bytea('token_hash').notNull(),
  invitedBy: uuid('invited_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  expiresAt: ts('expires_at').notNull(),
  acceptedAt: ts('accepted_at'),
  acceptedBy: uuid('accepted_by'),
  revokedAt: ts('revoked_at'),
});

export const auditLogs = pgTable('audit_logs', {
  id: uuidPk(),
  workspaceId: uuid('workspace_id'),
  actorType: text('actor_type').$type<'user' | 'system' | 'webhook' | 'schedule'>().notNull(),
  actorUserId: uuid('actor_user_id'),
  action: text('action').notNull(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  ipAddress: inet('ip_address'),
  requestId: text('request_id'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const workflows = pgTable('workflows', {
  id: uuidPk(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  status: text('status').$type<'active' | 'archived'>().notNull().default('active'),
  latestVersion: integer('latest_version'),
  createdBy: uuid('created_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  archivedAt: ts('archived_at'),
});

export const workflowDrafts = pgTable('workflow_drafts', {
  workflowId: uuid('workflow_id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  definition: jsonb('definition').$type<Record<string, unknown>>().notNull(),
  presentation: jsonb('presentation').$type<Record<string, unknown>>().notNull().default({}),
  revision: integer('revision').notNull().default(1),
  updatedBy: uuid('updated_by'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const workflowVersions = pgTable('workflow_versions', {
  id: uuidPk(),
  workspaceId: uuid('workspace_id').notNull(),
  workflowId: uuid('workflow_id').notNull(),
  version: integer('version').notNull(),
  schemaVersion: integer('schema_version').notNull(),
  definition: jsonb('definition').$type<Record<string, unknown>>().notNull(),
  definitionHash: text('definition_hash').notNull(),
  presentation: jsonb('presentation').$type<Record<string, unknown>>().notNull().default({}),
  sourceRevision: integer('source_revision').notNull(),
  publishedBy: uuid('published_by'),
  publishedAt: ts('published_at').notNull().defaultNow(),
});

export const credentials = pgTable('credentials', {
  id: uuidPk(),
  workspaceId: uuid('workspace_id').notNull(),
  name: text('name').notNull(),
  type: text('type').$type<'http_bearer' | 'api_key' | 'http_basic' | 'smtp'>().notNull(),
  version: integer('version').notNull().default(1),
  keyId: text('key_id').notNull(),
  nonce: bytea('nonce').notNull(),
  ciphertext: bytea('ciphertext').notNull(),
  createdBy: uuid('created_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  lastUsedAt: ts('last_used_at'),
  revokedAt: ts('revoked_at'),
});

export const workflowSchedules = pgTable('workflow_schedules', {
  id: uuidPk(),
  workspaceId: uuid('workspace_id').notNull(),
  workflowId: uuid('workflow_id').notNull(),
  cronExpression: text('cron_expression').notNull(),
  timezone: text('timezone').notNull(),
  missedRunPolicy: text('missed_run_policy')
    .$type<'skip' | 'catch_up_one'>()
    .notNull()
    .default('catch_up_one'),
  enabled: boolean('enabled').notNull().default(true),
  configVersion: integer('config_version').notNull().default(1),
  nextFireAt: ts('next_fire_at'),
  lastFireAt: ts('last_fire_at'),
  lastExecutionId: uuid('last_execution_id'),
  lastError: text('last_error'),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const scheduledOccurrences = pgTable(
  'scheduled_occurrences',
  {
    scheduleId: uuid('schedule_id').notNull(),
    fireAt: ts('fire_at').notNull(),
    executionId: uuid('execution_id'),
    outcome: text('outcome').notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.scheduleId, t.fireAt] })],
);

export const webhookEndpoints = pgTable('webhook_endpoints', {
  id: uuidPk(),
  workspaceId: uuid('workspace_id').notNull(),
  workflowId: uuid('workflow_id').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  secretKeyId: text('secret_key_id').notNull(),
  secretNonce: bytea('secret_nonce').notNull(),
  secretCiphertext: bytea('secret_ciphertext').notNull(),
  secretVersion: integer('secret_version').notNull().default(1),
  createdAt: ts('created_at').notNull().defaultNow(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  lastReceivedAt: ts('last_received_at'),
});

export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    endpointId: uuid('endpoint_id').notNull(),
    deliveryKey: text('delivery_key').notNull(),
    executionId: uuid('execution_id'),
    receivedAt: ts('received_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.endpointId, t.deliveryKey] })],
);

export const idempotencyRecords = pgTable(
  'idempotency_records',
  {
    workspaceId: uuid('workspace_id').notNull(),
    scope: text('scope').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestFingerprint: text('request_fingerprint').notNull(),
    responseStatus: integer('response_status').notNull(),
    responseBody: jsonb('response_body').$type<unknown>().notNull(),
    createdAt: ts('created_at').notNull().defaultNow(),
    expiresAt: ts('expires_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.scope, t.idempotencyKey] })],
);

export type ExecutionStatusValue =
  'QUEUED' | 'RUNNING' | 'CANCELLING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'TIMED_OUT';

export const executions = pgTable('executions', {
  id: uuidPk(),
  workspaceId: uuid('workspace_id').notNull(),
  workflowId: uuid('workflow_id').notNull(),
  workflowVersionId: uuid('workflow_version_id').notNull(),
  workflowVersion: integer('workflow_version').notNull(),
  status: text('status').$type<ExecutionStatusValue>().notNull().default('QUEUED'),
  triggerType: text('trigger_type').$type<'manual' | 'webhook' | 'schedule'>().notNull(),
  triggerInput: jsonb('trigger_input').$type<unknown>().notNull().default({}),
  rerunOfExecutionId: uuid('rerun_of_execution_id'),
  scheduleId: uuid('schedule_id'),
  scheduledFor: ts('scheduled_for'),
  createdBy: uuid('created_by'),
  createdAt: ts('created_at').notNull().defaultNow(),
  queueExpiresAt: ts('queue_expires_at').notNull(),
  startedAt: ts('started_at'),
  deadlineAt: ts('deadline_at'),
  finishedAt: ts('finished_at'),
  stopReason: text('stop_reason').$type<'CANCELLED' | 'FAILED' | 'TIMED_OUT'>(),
  cancelRequestedAt: ts('cancel_requested_at'),
  cancelRequestedBy: uuid('cancel_requested_by'),
  error: jsonb('error').$type<Record<string, unknown>>(),
  eventSeq: bigint('event_seq', { mode: 'number' }).notNull().default(0),
  lastProgressAt: ts('last_progress_at').notNull().defaultNow(),
  traceParent: text('trace_parent'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const nodeExecutions = pgTable('node_executions', {
  id: uuidPk(),
  executionId: uuid('execution_id').notNull(),
  workspaceId: uuid('workspace_id').notNull(),
  nodeId: text('node_id').notNull(),
  nodeType: text('node_type').notNull(),
  typeVersion: integer('type_version').notNull(),
  state: text('state').notNull().default('PENDING'),
  attempt: integer('attempt').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(1),
  readyAt: ts('ready_at'),
  dispatchedAt: ts('dispatched_at'),
  nextAttemptAt: ts('next_attempt_at'),
  startedAt: ts('started_at'),
  finishedAt: ts('finished_at'),
  leaseOwner: text('lease_owner'),
  leaseExpiresAt: ts('lease_expires_at'),
  fencingToken: bigint('fencing_token', { mode: 'number' }).notNull().default(0),
  output: jsonb('output').$type<unknown>(),
  error: jsonb('error').$type<Record<string, unknown>>(),
  propagatedAt: ts('propagated_at'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const nodeAttempts = pgTable('node_attempts', {
  id: uuidPk(),
  nodeExecutionId: uuid('node_execution_id').notNull(),
  executionId: uuid('execution_id').notNull(),
  nodeId: text('node_id').notNull(),
  attempt: integer('attempt').notNull(),
  fencingToken: bigint('fencing_token', { mode: 'number' }).notNull(),
  workerId: text('worker_id').notNull(),
  status: text('status').notNull().default('RUNNING'),
  errorClass: text('error_class'),
  error: jsonb('error').$type<Record<string, unknown>>(),
  outputBytes: integer('output_bytes'),
  startedAt: ts('started_at').notNull().defaultNow(),
  finishedAt: ts('finished_at'),
});

export const executionEdges = pgTable(
  'execution_edges',
  {
    executionId: uuid('execution_id').notNull(),
    edgeId: text('edge_id').notNull(),
    sourceNodeId: text('source_node_id').notNull(),
    sourceHandle: text('source_handle').notNull(),
    targetNodeId: text('target_node_id').notNull(),
    state: text('state').notNull().default('UNRESOLVED'),
  },
  (t) => [primaryKey({ columns: [t.executionId, t.edgeId] })],
);

export const executionEvents = pgTable(
  'execution_events',
  {
    executionId: uuid('execution_id').notNull(),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    type: text('type').notNull(),
    nodeId: text('node_id'),
    attempt: integer('attempt'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    createdAt: ts('created_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.executionId, t.seq] })],
);

export const outboxEvents = pgTable('outbox_events', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  topic: text('topic').notNull(),
  executionId: uuid('execution_id'),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
  availableAt: ts('available_at').notNull().defaultNow(),
  claimedBy: text('claimed_by'),
  claimedUntil: ts('claimed_until'),
  publishedAt: ts('published_at'),
  publishAttempts: integer('publish_attempts').notNull().default(0),
  lastError: text('last_error'),
});

export const queueDeadLetters = pgTable('queue_dead_letters', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  stream: text('stream').notNull(),
  messageId: text('message_id').notNull(),
  consumerGroup: text('consumer_group').notNull(),
  rawPayload: text('raw_payload').notNull(),
  reason: text('reason').notNull(),
  deliveryCount: integer('delivery_count').notNull(),
  createdAt: ts('created_at').notNull().defaultNow(),
});
