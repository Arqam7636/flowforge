import { z } from 'zod';
import { JsonValue, Timestamp, UserRef, Uuid } from './common.js';
import { ExecutionSummary } from './executions.js';
import { WorkflowSummary } from './workflows.js';

// ---- Credentials ---------------------------------------------------------------------------

export const CredentialType = z
  .enum(['http_bearer', 'api_key', 'http_basic', 'smtp'])
  .meta({ id: 'CredentialType' });

const secret = z.string().min(1).max(4096);
export const CredentialData = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('http_bearer'), token: secret }),
    z.object({ type: z.literal('api_key'), key: secret }),
    z.object({
      type: z.literal('http_basic'),
      username: z.string().min(1).max(256),
      password: secret,
    }),
    z.object({
      type: z.literal('smtp'),
      host: z.string().min(1).max(253),
      port: z.number().int().min(1).max(65535),
      secure: z.boolean(),
      username: z.string().max(256),
      password: z.string().max(4096),
      from: z.email(),
    }),
  ])
  .meta({
    id: 'CredentialData',
    description: 'Write-only secret material. Never returned by the API.',
  });

export const Credential = z
  .object({
    id: Uuid,
    name: z.string(),
    type: CredentialType,
    version: z.number().int(),
    createdBy: UserRef.nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    lastUsedAt: Timestamp.nullable(),
    revokedAt: Timestamp.nullable(),
    usage: z
      .object({ workflowCount: z.number().int() })
      .describe('Workflows whose draft or latest version reference this credential.'),
  })
  .meta({ id: 'Credential' });

export const CreateCredentialRequest = z
  .object({ name: z.string().trim().min(1).max(100), data: CredentialData })
  .meta({ id: 'CreateCredentialRequest' });

export const UpdateCredentialRequest = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    data: CredentialData.optional().describe('Replaces the secret; the type must not change.'),
  })
  .meta({ id: 'UpdateCredentialRequest' });

// ---- Schedules -----------------------------------------------------------------------------

export const Schedule = z
  .object({
    id: Uuid,
    workflowId: Uuid,
    workflowName: z.string(),
    cronExpression: z.string(),
    timezone: z.string(),
    missedRunPolicy: z.enum(['skip', 'catch_up_one']),
    enabled: z.boolean(),
    nextFireAt: Timestamp.nullable().describe('Computed by the scheduler; null until planned.'),
    lastFireAt: Timestamp.nullable(),
    lastExecutionId: Uuid.nullable(),
    lastError: z.string().nullable(),
    updatedAt: Timestamp,
  })
  .meta({ id: 'Schedule' });

export const UpdateScheduleRequest = z
  .object({ enabled: z.boolean() })
  .meta({ id: 'UpdateScheduleRequest' });

// ---- Webhooks ------------------------------------------------------------------------------

export const WebhookEndpoint = z
  .object({
    id: Uuid,
    workflowId: Uuid,
    workflowName: z.string(),
    url: z.string(),
    enabled: z.boolean(),
    secretVersion: z.number().int(),
    createdAt: Timestamp,
    lastReceivedAt: Timestamp.nullable(),
  })
  .meta({ id: 'WebhookEndpoint' });

export const UpdateWebhookRequest = z
  .object({ enabled: z.boolean() })
  .meta({ id: 'UpdateWebhookRequest' });

export const RotatedWebhookSecret = z
  .object({ endpoint: WebhookEndpoint, secret: z.string().describe('Shown once.') })
  .meta({ id: 'RotatedWebhookSecret' });

export const WebhookAccepted = z
  .object({
    executionId: Uuid,
    duplicate: z.boolean().describe('True when this delivery was already accepted.'),
  })
  .meta({ id: 'WebhookAccepted' });

// ---- Audit ---------------------------------------------------------------------------------

export const AuditLogEntry = z
  .object({
    id: Uuid,
    action: z.string(),
    actorType: z.enum(['user', 'system', 'webhook', 'schedule']),
    actor: UserRef.nullable(),
    targetType: z.string().nullable(),
    targetId: z.string().nullable(),
    metadata: z.record(z.string(), z.unknown()),
    ipAddress: z.string().nullable(),
    requestId: z.string().nullable(),
    createdAt: Timestamp,
  })
  .meta({ id: 'AuditLogEntry' });

export const ListAuditQuery = z.object({
  action: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(512).optional(),
});

// ---- Node registry -------------------------------------------------------------------------

export const NodeTypeInfo = z
  .object({
    type: z.string(),
    typeVersion: z.number().int(),
    category: z.string(),
    label: z.string(),
    description: z.string(),
    sourceHandles: z.array(z.string()),
    targetHandles: z.array(z.string()),
    multipleInputs: z.boolean(),
    supportsRetry: z.boolean(),
    supportsTimeout: z.boolean(),
    defaultTimeoutMs: z.number().int().nullable(),
    maxTimeoutMs: z.number().int().nullable(),
    configSchema: JsonValue.describe('JSON Schema (2020-12) for the node config.'),
  })
  .meta({ id: 'NodeTypeInfo' });

// ---- Overview statistics -------------------------------------------------------------------

export const OverviewQuery = z.object({ range: z.enum(['24h', '7d', '30d']).default('7d') });

export const OverviewStats = z
  .object({
    range: z.enum(['24h', '7d', '30d']),
    generatedAt: Timestamp,
    totals: z.object({
      total: z.number().int(),
      succeeded: z.number().int(),
      failed: z.number().int(),
      cancelled: z.number().int(),
      timedOut: z.number().int(),
      active: z
        .number()
        .int()
        .describe('QUEUED, RUNNING or CANCELLING right now (not range-bound).'),
    }),
    successRate: z
      .number()
      .nullable()
      .describe('succeeded / finished in range; null if nothing finished.'),
    durationMs: z.object({
      p50: z.number().nullable(),
      p95: z.number().nullable(),
      avg: z.number().nullable(),
    }),
    timeseries: z.array(
      z.object({
        bucketStart: Timestamp,
        succeeded: z.number().int(),
        failed: z.number().int(),
        other: z.number().int(),
      }),
    ),
    recentExecutions: z.array(ExecutionSummary),
    recentWorkflows: z.array(WorkflowSummary),
  })
  .meta({ id: 'OverviewStats' });
