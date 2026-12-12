import { z } from 'zod';
import { VALIDATION_CODES } from '@flowforge/workflow-schema';
import { JsonValue, Timestamp, UserRef, Uuid } from './common.js';

/**
 * Structural envelope only. The authoritative validation is `validateWorkflow` from
 * @flowforge/workflow-schema (JSON Schema + graph semantics), applied by the API on save/publish.
 */
export const WorkflowDefinitionBody = z
  .looseObject({
    schemaVersion: z.number().int(),
    nodes: z.array(
      z.looseObject({
        id: z.string(),
        type: z.string(),
        typeVersion: z.number().int(),
        config: z.record(z.string(), z.unknown()),
      }),
    ),
    edges: z.array(
      z.looseObject({
        id: z.string(),
        source: z.string(),
        target: z.string(),
        sourceHandle: z.string(),
        targetHandle: z.string(),
      }),
    ),
    settings: z.record(z.string(), z.unknown()).optional(),
  })
  .meta({
    id: 'WorkflowDefinition',
    description: 'See packages/workflow-schema/schema/workflow.v1.schema.json.',
  });

export const WorkflowPresentationBody = z
  .looseObject({
    nodes: z.record(z.string(), z.object({ x: z.number(), y: z.number() })).optional(),
    viewport: z.object({ x: z.number(), y: z.number(), zoom: z.number() }).optional(),
  })
  .meta({ id: 'WorkflowPresentation', description: 'Editor layout. Never affects execution.' });

export const ValidationIssue = z
  .object({
    code: z.enum(VALIDATION_CODES),
    message: z.string(),
    nodeId: z.string().optional(),
    edgeId: z.string().optional(),
    path: z.string().optional(),
  })
  .meta({ id: 'ValidationIssue' });

export const ValidationResult = z
  .object({ valid: z.boolean(), errors: z.array(ValidationIssue) })
  .meta({ id: 'ValidationResult' });

export const WorkflowStatus = z.enum(['active', 'archived']).meta({ id: 'WorkflowStatus' });
export const TriggerType = z.enum(['manual', 'webhook', 'schedule']).meta({ id: 'TriggerType' });

export const ExecutionStatus = z
  .enum(['QUEUED', 'RUNNING', 'CANCELLING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT'])
  .meta({ id: 'ExecutionStatus' });
export type ExecutionStatus = z.infer<typeof ExecutionStatus>;

export const WorkflowSummary = z
  .object({
    id: Uuid,
    name: z.string(),
    description: z.string(),
    status: WorkflowStatus,
    triggerType: TriggerType.nullable().describe('Trigger of the current draft.'),
    latestVersion: z.number().int().nullable(),
    draftRevision: z.number().int(),
    hasUnpublishedChanges: z.boolean(),
    createdBy: UserRef.nullable(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
    lastExecution: z.object({ id: Uuid, status: ExecutionStatus, createdAt: Timestamp }).nullable(),
  })
  .meta({ id: 'WorkflowSummary' });
export type WorkflowSummary = z.infer<typeof WorkflowSummary>;

export const WorkflowDraft = z
  .object({
    definition: WorkflowDefinitionBody,
    presentation: WorkflowPresentationBody,
    revision: z.number().int(),
    updatedAt: Timestamp,
    updatedBy: UserRef.nullable(),
  })
  .meta({ id: 'WorkflowDraft' });

export const WorkflowDetail = WorkflowSummary.extend({ draft: WorkflowDraft }).meta({
  id: 'WorkflowDetail',
});
export type WorkflowDetail = z.infer<typeof WorkflowDetail>;

export const ListWorkflowsQuery = z.object({
  search: z.string().trim().max(120).optional(),
  status: WorkflowStatus.default('active'),
  sort: z.enum(['updated', 'name', 'created']).default('updated'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().max(512).optional(),
});

export const CreateWorkflowRequest = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).default(''),
    definition: WorkflowDefinitionBody.optional(),
    presentation: WorkflowPresentationBody.optional(),
  })
  .meta({ id: 'CreateWorkflowRequest' });

export const UpdateWorkflowRequest = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    status: WorkflowStatus.optional().describe(
      'Set to "archived" to archive, "active" to restore.',
    ),
  })
  .meta({ id: 'UpdateWorkflowRequest' });

export const SaveDraftRequest = z
  .object({
    revision: z
      .number()
      .int()
      .min(1)
      .describe('The draft revision this edit is based on (optimistic concurrency).'),
    definition: WorkflowDefinitionBody,
    presentation: WorkflowPresentationBody.default({}),
  })
  .meta({ id: 'SaveDraftRequest' });

export const SaveDraftResponse = z
  .object({ revision: z.number().int(), updatedAt: Timestamp, validation: ValidationResult })
  .meta({ id: 'SaveDraftResponse' });

export const ValidateRequest = z
  .object({
    definition: WorkflowDefinitionBody.optional().describe('Omit to validate the stored draft.'),
  })
  .meta({ id: 'ValidateRequest' });

export const PublishRequest = z
  .object({
    revision: z.number().int().min(1).describe('Draft revision to publish; must be current.'),
  })
  .meta({ id: 'PublishRequest' });

export const WorkflowVersionSummary = z
  .object({
    id: Uuid,
    version: z.number().int(),
    definitionHash: z.string(),
    sourceRevision: z.number().int(),
    publishedAt: Timestamp,
    publishedBy: UserRef.nullable(),
  })
  .meta({ id: 'WorkflowVersionSummary' });

export const WorkflowVersionDetail = WorkflowVersionSummary.extend({
  definition: WorkflowDefinitionBody,
  presentation: WorkflowPresentationBody,
}).meta({ id: 'WorkflowVersionDetail' });

export const PublishResponse = z
  .object({
    version: WorkflowVersionSummary,
    webhook: z
      .object({ id: Uuid, url: z.string(), secret: z.string().describe('Shown once.') })
      .nullable()
      .describe('Present when publishing created a webhook endpoint.'),
  })
  .meta({ id: 'PublishResponse' });

export const RestoreVersionRequest = z
  .object({
    revision: z.number().int().min(1).describe('Current draft revision (optimistic concurrency).'),
  })
  .meta({ id: 'RestoreVersionRequest' });

export const DuplicateWorkflowRequest = z
  .object({ name: z.string().trim().min(1).max(120).optional() })
  .meta({ id: 'DuplicateWorkflowRequest' });

export const WorkflowExport = z
  .object({
    format: z.literal('flowforge.workflow'),
    exportVersion: z.literal(1),
    name: z.string().min(1).max(120),
    description: z.string().max(2000).default(''),
    definition: WorkflowDefinitionBody,
    presentation: WorkflowPresentationBody.default({}),
    requiredCredentials: z
      .array(z.object({ nodeId: z.string(), field: z.string() }))
      .default([])
      .describe(
        'Credential references are removed on export and must be re-selected after import.',
      ),
  })
  .meta({ id: 'WorkflowExport' });

export const ImportWorkflowRequest = z
  .object({ document: WorkflowExport, name: z.string().trim().min(1).max(120).optional() })
  .meta({ id: 'ImportWorkflowRequest' });

export const RunWorkflowRequest = z
  .object({
    input: JsonValue.default({}).describe('Becomes $trigger.body.'),
    version: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Published version to run; defaults to the latest.'),
  })
  .meta({ id: 'RunWorkflowRequest' });
