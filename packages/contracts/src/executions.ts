import { z } from 'zod';
import { JsonValue, PageQuery, Timestamp, Uuid } from './common.js';
import {
  ExecutionStatus,
  TriggerType,
  WorkflowDefinitionBody,
  WorkflowPresentationBody,
} from './workflows.js';

export const NodeState = z
  .enum([
    'PENDING',
    'READY',
    'RUNNING',
    'RETRY_WAIT',
    'WAITING',
    'SUCCEEDED',
    'FAILED',
    'SKIPPED',
    'CANCELLED',
    'TIMED_OUT',
    'OUTCOME_UNKNOWN',
  ])
  .meta({ id: 'NodeState' });
export type NodeState = z.infer<typeof NodeState>;

export const TERMINAL_EXECUTION_STATUSES = [
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
] as const;
export const TERMINAL_NODE_STATES = [
  'SUCCEEDED',
  'FAILED',
  'SKIPPED',
  'CANCELLED',
  'TIMED_OUT',
  'OUTCOME_UNKNOWN',
] as const;

export const ExecutionError = z
  .object({ code: z.string(), message: z.string(), nodeId: z.string().optional() })
  .meta({ id: 'ExecutionError' });

export const ExecutionSummary = z
  .object({
    id: Uuid,
    workflowId: Uuid,
    workflowName: z.string(),
    workflowVersion: z.number().int(),
    status: ExecutionStatus,
    triggerType: TriggerType,
    rerunOfExecutionId: Uuid.nullable(),
    createdAt: Timestamp,
    startedAt: Timestamp.nullable(),
    finishedAt: Timestamp.nullable(),
    durationMs: z.number().int().nullable(),
    error: ExecutionError.nullable(),
  })
  .meta({ id: 'ExecutionSummary' });
export type ExecutionSummary = z.infer<typeof ExecutionSummary>;

export const ExecutionDetail = ExecutionSummary.extend({
  stopReason: z.enum(['CANCELLED', 'FAILED', 'TIMED_OUT']).nullable(),
  cancelRequestedAt: Timestamp.nullable(),
  deadlineAt: Timestamp.nullable(),
  scheduledFor: Timestamp.nullable(),
  triggerInput: JsonValue.nullable().describe('Null when the caller may not read payloads.'),
  lastEventSeq: z.number().int(),
  version: z.object({
    id: Uuid,
    version: z.number().int(),
    definition: WorkflowDefinitionBody,
    presentation: WorkflowPresentationBody,
  }),
}).meta({ id: 'ExecutionDetail' });
export type ExecutionDetail = z.infer<typeof ExecutionDetail>;

export const NodeAttempt = z
  .object({
    attempt: z.number().int(),
    status: z.enum([
      'RUNNING',
      'SUCCEEDED',
      'FAILED',
      'TIMED_OUT',
      'CANCELLED',
      'OUTCOME_UNKNOWN',
      'ABANDONED',
    ]),
    workerId: z.string(),
    errorClass: z.enum(['retryable', 'permanent', 'ambiguous', 'cancelled']).nullable(),
    error: ExecutionError.nullable(),
    startedAt: Timestamp,
    finishedAt: Timestamp.nullable(),
    durationMs: z.number().int().nullable(),
  })
  .meta({ id: 'NodeAttempt' });

export const NodeExecution = z
  .object({
    id: Uuid,
    nodeId: z.string(),
    nodeType: z.string(),
    state: NodeState,
    attempt: z.number().int(),
    maxAttempts: z.number().int(),
    readyAt: Timestamp.nullable(),
    startedAt: Timestamp.nullable(),
    finishedAt: Timestamp.nullable(),
    nextAttemptAt: Timestamp.nullable(),
    durationMs: z.number().int().nullable(),
    output: JsonValue.nullable().describe(
      'Sanitized node output; null when absent or not readable by the caller.',
    ),
    outputTruncated: z.boolean(),
    error: ExecutionError.nullable(),
    attempts: z.array(NodeAttempt),
  })
  .meta({ id: 'NodeExecution' });
export type NodeExecution = z.infer<typeof NodeExecution>;

export const ExecutionEdgeState = z
  .object({ edgeId: z.string(), state: z.enum(['UNRESOLVED', 'ACTIVE', 'INACTIVE']) })
  .meta({
    id: 'ExecutionEdgeState',
    description: 'Durable edge resolution (which branches were taken).',
  });

export const ExecutionNodes = z
  .object({
    items: z.array(NodeExecution),
    edges: z
      .array(ExecutionEdgeState)
      .describe(
        'Edge states are visible to every reader, including viewers without payload access.',
      ),
  })
  .meta({ id: 'NodeExecutionList' });

export const StreamQuery = z.object({
  after: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Resume after this event sequence (alternative to Last-Event-ID for manual reconnects).',
    ),
});

export const ExecutionEvent = z
  .object({
    seq: z.number().int(),
    type: z.string(),
    nodeId: z.string().nullable(),
    attempt: z.number().int().nullable(),
    payload: z.record(z.string(), z.unknown()),
    createdAt: Timestamp,
  })
  .meta({ id: 'ExecutionEvent' });
export type ExecutionEvent = z.infer<typeof ExecutionEvent>;

export const ListExecutionsQuery = PageQuery.extend({
  workflowId: Uuid.optional(),
  status: z
    .preprocess((v) => (typeof v === 'string' ? v.split(',') : v), z.array(ExecutionStatus).max(7))
    .optional()
    .describe('Comma-separated statuses.'),
  triggerType: TriggerType.optional(),
  from: Timestamp.optional(),
  to: Timestamp.optional(),
  search: z
    .string()
    .trim()
    .max(120)
    .optional()
    .describe('Execution id (or prefix) or workflow name.'),
});

export const ListEventsQuery = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export const EventPage = z
  .object({ items: z.array(ExecutionEvent), nextAfter: z.number().int(), hasMore: z.boolean() })
  .meta({ id: 'EventPage' });

/** Server-Sent Event names emitted by GET …/executions/{id}/stream. */
export const SSE_EVENTS = {
  event: 'execution-event',
  heartbeat: 'heartbeat',
  /** The requested cursor is older than retained history: reload the snapshot, then reconnect. */
  reset: 'reset',
  /** The execution is terminal and every event was delivered. */
  end: 'end',
} as const;
