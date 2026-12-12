import { z } from 'zod';
import * as A from './auth.js';
import { listOf, pageOf, PageQuery, Uuid } from './common.js';
import * as E from './executions.js';
import type { Permission } from './permissions.js';
import * as R from './resources.js';
import * as W from './workflows.js';
import * as WS from './workspaces.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RouteContract {
  operationId: string;
  method: HttpMethod;
  /** OpenAPI-style path relative to /api/v1, e.g. `/workspaces/{workspaceId}`. */
  path: string;
  summary: string;
  tag: string;
  auth: 'session' | 'public' | 'webhook-signature';
  permission?: Permission;
  params?: z.ZodObject;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** Success status → response schema (`null` = no body). */
  responses: Record<number, z.ZodType | null>;
  /** Additional documented error statuses. */
  errors?: number[];
  headers?: Record<string, { description: string; required?: boolean }>;
  /** Response is a text/event-stream instead of JSON. */
  stream?: boolean;
}

const route = <T extends RouteContract>(r: T) => r;

const WsParams = z.object({ workspaceId: Uuid });
const WfParams = WsParams.extend({ workflowId: Uuid });
const ExParams = WsParams.extend({ executionId: Uuid });
const idempotencyKeyHeader = {
  'Idempotency-Key': { description: 'Retries with the same key and body return the original response (24 h).' },
};

export const routes = {
  // ---- Auth -----------------------------------------------------------------------------
  register: route({ operationId: 'register', method: 'POST', path: '/auth/register', summary: 'Create an account and sign in', tag: 'Auth', auth: 'public', body: A.RegisterRequest, responses: { 201: A.CurrentUser }, errors: [400, 409, 429] }),
  login: route({ operationId: 'login', method: 'POST', path: '/auth/login', summary: 'Sign in', tag: 'Auth', auth: 'public', body: A.LoginRequest, responses: { 200: A.CurrentUser }, errors: [400, 401, 429] }),
  logout: route({ operationId: 'logout', method: 'POST', path: '/auth/logout', summary: 'Sign out (revokes the current session)', tag: 'Auth', auth: 'session', responses: { 204: null } }),
  me: route({ operationId: 'getCurrentUser', method: 'GET', path: '/auth/me', summary: 'Current user, memberships and CSRF token', tag: 'Auth', auth: 'session', responses: { 200: A.CurrentUser }, errors: [401] }),
  changePassword: route({ operationId: 'changePassword', method: 'POST', path: '/auth/password/change', summary: 'Change password (rotates the session, revokes others)', tag: 'Auth', auth: 'session', body: A.ChangePasswordRequest, responses: { 200: A.CurrentUser }, errors: [400, 401, 429] }),
  requestPasswordReset: route({ operationId: 'requestPasswordReset', method: 'POST', path: '/auth/password/reset-request', summary: 'Email a single-use reset link (always 202)', tag: 'Auth', auth: 'public', body: A.PasswordResetRequest, responses: { 202: null }, errors: [400, 429] }),
  resetPassword: route({ operationId: 'resetPassword', method: 'POST', path: '/auth/password/reset', summary: 'Reset password with a token (revokes all sessions)', tag: 'Auth', auth: 'public', body: A.PasswordResetConfirm, responses: { 204: null }, errors: [400, 429] }),
  listSessions: route({ operationId: 'listSessions', method: 'GET', path: '/auth/sessions', summary: 'Active sessions of the current user', tag: 'Auth', auth: 'session', responses: { 200: listOf(A.SessionInfo, 'SessionList') } }),
  revokeSession: route({ operationId: 'revokeSession', method: 'DELETE', path: '/auth/sessions/{sessionId}', summary: 'Revoke one of your sessions', tag: 'Auth', auth: 'session', params: z.object({ sessionId: Uuid }), responses: { 204: null }, errors: [404] }),
  acceptInvitation: route({ operationId: 'acceptInvitation', method: 'POST', path: '/invitations/accept', summary: 'Accept a workspace invitation', tag: 'Workspaces', auth: 'session', body: WS.AcceptInvitationRequest, responses: { 200: A.WorkspaceMembership }, errors: [400, 404, 409] }),

  // ---- Workspaces -----------------------------------------------------------------------
  listWorkspaces: route({ operationId: 'listWorkspaces', method: 'GET', path: '/workspaces', summary: 'Workspaces the user belongs to', tag: 'Workspaces', auth: 'session', responses: { 200: listOf(A.WorkspaceMembership, 'WorkspaceMembershipList') } }),
  createWorkspace: route({ operationId: 'createWorkspace', method: 'POST', path: '/workspaces', summary: 'Create a workspace (you become owner)', tag: 'Workspaces', auth: 'session', body: WS.CreateWorkspaceRequest, responses: { 201: WS.Workspace }, errors: [400, 409] }),
  getWorkspace: route({ operationId: 'getWorkspace', method: 'GET', path: '/workspaces/{workspaceId}', summary: 'Workspace details', tag: 'Workspaces', auth: 'session', permission: 'workspace.read', params: WsParams, responses: { 200: WS.Workspace }, errors: [404] }),
  updateWorkspace: route({ operationId: 'updateWorkspace', method: 'PATCH', path: '/workspaces/{workspaceId}', summary: 'Update workspace settings', tag: 'Workspaces', auth: 'session', permission: 'workspace.update', params: WsParams, body: WS.UpdateWorkspaceRequest, responses: { 200: WS.Workspace }, errors: [400, 403, 404] }),
  listMembers: route({ operationId: 'listMembers', method: 'GET', path: '/workspaces/{workspaceId}/members', summary: 'Workspace members', tag: 'Workspaces', auth: 'session', permission: 'members.read', params: WsParams, responses: { 200: listOf(WS.Member, 'MemberList') } }),
  updateMember: route({ operationId: 'updateMember', method: 'PATCH', path: '/workspaces/{workspaceId}/members/{userId}', summary: 'Change a member role', tag: 'Workspaces', auth: 'session', permission: 'members.manage', params: WsParams.extend({ userId: Uuid }), body: WS.UpdateMemberRequest, responses: { 200: WS.Member }, errors: [400, 403, 404] }),
  removeMember: route({ operationId: 'removeMember', method: 'DELETE', path: '/workspaces/{workspaceId}/members/{userId}', summary: 'Remove a member (or leave)', tag: 'Workspaces', auth: 'session', permission: 'workspace.read', params: WsParams.extend({ userId: Uuid }), responses: { 204: null }, errors: [403, 404, 409] }),
  transferOwnership: route({ operationId: 'transferOwnership', method: 'POST', path: '/workspaces/{workspaceId}/transfer-ownership', summary: 'Transfer ownership to another member', tag: 'Workspaces', auth: 'session', permission: 'workspace.transfer_ownership', params: WsParams, body: WS.TransferOwnershipRequest, responses: { 200: listOf(WS.Member, 'MemberList') }, errors: [400, 403, 404] }),
  listInvitations: route({ operationId: 'listInvitations', method: 'GET', path: '/workspaces/{workspaceId}/invitations', summary: 'Pending invitations', tag: 'Workspaces', auth: 'session', permission: 'invitations.manage', params: WsParams, responses: { 200: listOf(WS.Invitation, 'InvitationList') } }),
  createInvitation: route({ operationId: 'createInvitation', method: 'POST', path: '/workspaces/{workspaceId}/invitations', summary: 'Invite someone by email', tag: 'Workspaces', auth: 'session', permission: 'invitations.manage', params: WsParams, body: WS.CreateInvitationRequest, responses: { 201: WS.CreatedInvitation }, errors: [400, 403, 409, 429] }),
  revokeInvitation: route({ operationId: 'revokeInvitation', method: 'DELETE', path: '/workspaces/{workspaceId}/invitations/{invitationId}', summary: 'Revoke an invitation', tag: 'Workspaces', auth: 'session', permission: 'invitations.manage', params: WsParams.extend({ invitationId: Uuid }), responses: { 204: null }, errors: [404] }),

  // ---- Workflows ------------------------------------------------------------------------
  listWorkflows: route({ operationId: 'listWorkflows', method: 'GET', path: '/workspaces/{workspaceId}/workflows', summary: 'List workflows', tag: 'Workflows', auth: 'session', permission: 'workflows.read', params: WsParams, query: W.ListWorkflowsQuery, responses: { 200: pageOf(W.WorkflowSummary, 'WorkflowPage') } }),
  createWorkflow: route({ operationId: 'createWorkflow', method: 'POST', path: '/workspaces/{workspaceId}/workflows', summary: 'Create a workflow', tag: 'Workflows', auth: 'session', permission: 'workflows.write', params: WsParams, body: W.CreateWorkflowRequest, responses: { 201: W.WorkflowDetail }, errors: [400, 403] }),
  importWorkflow: route({ operationId: 'importWorkflow', method: 'POST', path: '/workspaces/{workspaceId}/workflows/import', summary: 'Import a workflow export document', tag: 'Workflows', auth: 'session', permission: 'workflows.write', params: WsParams, body: W.ImportWorkflowRequest, responses: { 201: W.WorkflowDetail }, errors: [400, 403] }),
  getWorkflow: route({ operationId: 'getWorkflow', method: 'GET', path: '/workspaces/{workspaceId}/workflows/{workflowId}', summary: 'Workflow with its draft', tag: 'Workflows', auth: 'session', permission: 'workflows.read', params: WfParams, responses: { 200: W.WorkflowDetail }, errors: [404] }),
  updateWorkflow: route({ operationId: 'updateWorkflow', method: 'PATCH', path: '/workspaces/{workspaceId}/workflows/{workflowId}', summary: 'Edit metadata, archive or restore', tag: 'Workflows', auth: 'session', permission: 'workflows.write', params: WfParams, body: W.UpdateWorkflowRequest, responses: { 200: W.WorkflowDetail }, errors: [400, 403, 404] }),
  saveDraft: route({ operationId: 'saveDraft', method: 'PUT', path: '/workspaces/{workspaceId}/workflows/{workflowId}/draft', summary: 'Save the draft (optimistic concurrency on revision)', tag: 'Workflows', auth: 'session', permission: 'workflows.write', params: WfParams, body: W.SaveDraftRequest, responses: { 200: W.SaveDraftResponse }, errors: [400, 403, 404, 409, 413] }),
  validateWorkflow: route({ operationId: 'validateWorkflow', method: 'POST', path: '/workspaces/{workspaceId}/workflows/{workflowId}/validate', summary: 'Validate a definition or the stored draft', tag: 'Workflows', auth: 'session', permission: 'workflows.read', params: WfParams, body: W.ValidateRequest, responses: { 200: W.ValidationResult }, errors: [400, 404] }),
  publishWorkflow: route({ operationId: 'publishWorkflow', method: 'POST', path: '/workspaces/{workspaceId}/workflows/{workflowId}/publish', summary: 'Validate and publish the draft as an immutable version', tag: 'Workflows', auth: 'session', permission: 'workflows.publish', params: WfParams, body: W.PublishRequest, responses: { 201: W.PublishResponse }, errors: [403, 404, 409, 422] }),
  listVersions: route({ operationId: 'listVersions', method: 'GET', path: '/workspaces/{workspaceId}/workflows/{workflowId}/versions', summary: 'Published versions, newest first', tag: 'Workflows', auth: 'session', permission: 'workflows.read', params: WfParams, responses: { 200: listOf(W.WorkflowVersionSummary, 'WorkflowVersionList') } }),
  getVersion: route({ operationId: 'getVersion', method: 'GET', path: '/workspaces/{workspaceId}/workflows/{workflowId}/versions/{version}', summary: 'A published version', tag: 'Workflows', auth: 'session', permission: 'workflows.read', params: WfParams.extend({ version: z.coerce.number().int().min(1) }), responses: { 200: W.WorkflowVersionDetail }, errors: [404] }),
  restoreVersion: route({ operationId: 'restoreVersion', method: 'POST', path: '/workspaces/{workspaceId}/workflows/{workflowId}/versions/{version}/restore', summary: 'Copy a published version into the draft', tag: 'Workflows', auth: 'session', permission: 'workflows.write', params: WfParams.extend({ version: z.coerce.number().int().min(1) }), body: W.RestoreVersionRequest, responses: { 200: W.WorkflowDetail }, errors: [404, 409] }),
  duplicateWorkflow: route({ operationId: 'duplicateWorkflow', method: 'POST', path: '/workspaces/{workspaceId}/workflows/{workflowId}/duplicate', summary: 'Duplicate a workflow (draft only)', tag: 'Workflows', auth: 'session', permission: 'workflows.write', params: WfParams, body: W.DuplicateWorkflowRequest, responses: { 201: W.WorkflowDetail }, errors: [404] }),
  exportWorkflow: route({ operationId: 'exportWorkflow', method: 'GET', path: '/workspaces/{workspaceId}/workflows/{workflowId}/export', summary: 'Export the draft as JSON (credentials removed)', tag: 'Workflows', auth: 'session', permission: 'workflows.read', params: WfParams, responses: { 200: W.WorkflowExport }, errors: [404] }),
  runWorkflow: route({ operationId: 'runWorkflow', method: 'POST', path: '/workspaces/{workspaceId}/workflows/{workflowId}/executions', summary: 'Start an execution of a published version', tag: 'Executions', auth: 'session', permission: 'executions.run', params: WfParams, body: W.RunWorkflowRequest, headers: idempotencyKeyHeader, responses: { 202: E.ExecutionSummary }, errors: [400, 403, 404, 409, 413, 422, 429] }),
  getWorkflowWebhook: route({ operationId: 'getWorkflowWebhook', method: 'GET', path: '/workspaces/{workspaceId}/workflows/{workflowId}/webhook', summary: 'Webhook endpoint of a workflow', tag: 'Webhooks', auth: 'session', permission: 'webhooks.read', params: WfParams, responses: { 200: R.WebhookEndpoint }, errors: [404] }),

  // ---- Executions -----------------------------------------------------------------------
  listExecutions: route({ operationId: 'listExecutions', method: 'GET', path: '/workspaces/{workspaceId}/executions', summary: 'Execution history (cursor pagination, newest first)', tag: 'Executions', auth: 'session', permission: 'executions.read', params: WsParams, query: E.ListExecutionsQuery, responses: { 200: pageOf(E.ExecutionSummary, 'ExecutionPage') } }),
  getExecution: route({ operationId: 'getExecution', method: 'GET', path: '/workspaces/{workspaceId}/executions/{executionId}', summary: 'Execution snapshot with its immutable version', tag: 'Executions', auth: 'session', permission: 'executions.read', params: ExParams, responses: { 200: E.ExecutionDetail }, errors: [404] }),
  listExecutionNodes: route({ operationId: 'listExecutionNodes', method: 'GET', path: '/workspaces/{workspaceId}/executions/{executionId}/nodes', summary: 'Node states, attempts and sanitized outputs', tag: 'Executions', auth: 'session', permission: 'executions.read', params: ExParams, responses: { 200: listOf(E.NodeExecution, 'NodeExecutionList') }, errors: [404] }),
  listExecutionEvents: route({ operationId: 'listExecutionEvents', method: 'GET', path: '/workspaces/{workspaceId}/executions/{executionId}/events', summary: 'Persisted events after a sequence number', tag: 'Executions', auth: 'session', permission: 'executions.read', params: ExParams, query: E.ListEventsQuery, responses: { 200: E.EventPage }, errors: [404] }),
  streamExecution: route({ operationId: 'streamExecution', method: 'GET', path: '/workspaces/{workspaceId}/executions/{executionId}/stream', summary: 'Server-Sent Events: replay from Last-Event-ID, then live', tag: 'Executions', auth: 'session', permission: 'executions.read', params: ExParams, stream: true, headers: { 'Last-Event-ID': { description: 'Resume after this event sequence number.' } }, responses: { 200: null }, errors: [404, 429] }),
  cancelExecution: route({ operationId: 'cancelExecution', method: 'POST', path: '/workspaces/{workspaceId}/executions/{executionId}/cancel', summary: 'Request cancellation', tag: 'Executions', auth: 'session', permission: 'executions.cancel', params: ExParams, responses: { 202: E.ExecutionSummary }, errors: [403, 404, 409] }),
  rerunExecution: route({ operationId: 'rerunExecution', method: 'POST', path: '/workspaces/{workspaceId}/executions/{executionId}/rerun', summary: 'Start a new execution with the same version and input', tag: 'Executions', auth: 'session', permission: 'executions.run', params: ExParams, headers: idempotencyKeyHeader, responses: { 202: E.ExecutionSummary }, errors: [403, 404, 409, 429] }),
  getOverview: route({ operationId: 'getOverview', method: 'GET', path: '/workspaces/{workspaceId}/stats/overview', summary: 'Dashboard statistics computed from persisted executions', tag: 'Executions', auth: 'session', permission: 'executions.read', params: WsParams, query: R.OverviewQuery, responses: { 200: R.OverviewStats } }),

  // ---- Credentials ----------------------------------------------------------------------
  listCredentials: route({ operationId: 'listCredentials', method: 'GET', path: '/workspaces/{workspaceId}/credentials', summary: 'Credential metadata (never secrets)', tag: 'Credentials', auth: 'session', permission: 'credentials.read', params: WsParams, responses: { 200: listOf(R.Credential, 'CredentialList') } }),
  createCredential: route({ operationId: 'createCredential', method: 'POST', path: '/workspaces/{workspaceId}/credentials', summary: 'Store an encrypted credential', tag: 'Credentials', auth: 'session', permission: 'credentials.manage', params: WsParams, body: R.CreateCredentialRequest, responses: { 201: R.Credential }, errors: [400, 403, 409] }),
  updateCredential: route({ operationId: 'updateCredential', method: 'PATCH', path: '/workspaces/{workspaceId}/credentials/{credentialId}', summary: 'Rename or replace the secret (new version)', tag: 'Credentials', auth: 'session', permission: 'credentials.manage', params: WsParams.extend({ credentialId: Uuid }), body: R.UpdateCredentialRequest, responses: { 200: R.Credential }, errors: [400, 403, 404, 409] }),
  revokeCredential: route({ operationId: 'revokeCredential', method: 'POST', path: '/workspaces/{workspaceId}/credentials/{credentialId}/revoke', summary: 'Revoke a credential; nodes using it fail securely', tag: 'Credentials', auth: 'session', permission: 'credentials.manage', params: WsParams.extend({ credentialId: Uuid }), responses: { 200: R.Credential }, errors: [403, 404] }),

  // ---- Schedules & webhooks -------------------------------------------------------------
  listSchedules: route({ operationId: 'listSchedules', method: 'GET', path: '/workspaces/{workspaceId}/schedules', summary: 'Schedules derived from published schedule triggers', tag: 'Schedules', auth: 'session', permission: 'schedules.read', params: WsParams, responses: { 200: listOf(R.Schedule, 'ScheduleList') } }),
  updateSchedule: route({ operationId: 'updateSchedule', method: 'PATCH', path: '/workspaces/{workspaceId}/schedules/{scheduleId}', summary: 'Enable or disable a schedule', tag: 'Schedules', auth: 'session', permission: 'schedules.manage', params: WsParams.extend({ scheduleId: Uuid }), body: R.UpdateScheduleRequest, responses: { 200: R.Schedule }, errors: [403, 404] }),
  listWebhooks: route({ operationId: 'listWebhooks', method: 'GET', path: '/workspaces/{workspaceId}/webhooks', summary: 'Webhook endpoints', tag: 'Webhooks', auth: 'session', permission: 'webhooks.read', params: WsParams, responses: { 200: listOf(R.WebhookEndpoint, 'WebhookEndpointList') } }),
  updateWebhook: route({ operationId: 'updateWebhook', method: 'PATCH', path: '/workspaces/{workspaceId}/webhooks/{webhookId}', summary: 'Enable or disable a webhook endpoint', tag: 'Webhooks', auth: 'session', permission: 'webhooks.manage', params: WsParams.extend({ webhookId: Uuid }), body: R.UpdateWebhookRequest, responses: { 200: R.WebhookEndpoint }, errors: [403, 404] }),
  rotateWebhookSecret: route({ operationId: 'rotateWebhookSecret', method: 'POST', path: '/workspaces/{workspaceId}/webhooks/{webhookId}/rotate-secret', summary: 'Generate a new signing secret (shown once)', tag: 'Webhooks', auth: 'session', permission: 'webhooks.manage', params: WsParams.extend({ webhookId: Uuid }), responses: { 200: R.RotatedWebhookSecret }, errors: [403, 404] }),
  receiveWebhook: route({ operationId: 'receiveWebhook', method: 'POST', path: '/hooks/{webhookId}', summary: 'Webhook ingress (HMAC-SHA256 signed; see docs/api/webhooks.md)', tag: 'Webhooks', auth: 'webhook-signature', params: z.object({ webhookId: Uuid }), body: z.unknown(), headers: { 'X-FlowForge-Signature': { description: 't=<unix>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">', required: true }, 'Idempotency-Key': { description: 'Optional sender-provided delivery id used for deduplication.' } }, responses: { 202: R.WebhookAccepted }, errors: [400, 401, 404, 413, 429] }),

  // ---- Audit & registry -----------------------------------------------------------------
  listAuditLogs: route({ operationId: 'listAuditLogs', method: 'GET', path: '/workspaces/{workspaceId}/audit-logs', summary: 'Audit history (cursor pagination)', tag: 'Audit', auth: 'session', permission: 'audit.read', params: WsParams, query: R.ListAuditQuery, responses: { 200: pageOf(R.AuditLogEntry, 'AuditLogPage') } }),
  listNodeTypes: route({ operationId: 'listNodeTypes', method: 'GET', path: '/node-types', summary: 'Node registry with configuration schemas', tag: 'Registry', auth: 'session', responses: { 200: listOf(R.NodeTypeInfo, 'NodeTypeList') } }),
} satisfies Record<string, RouteContract>;

export type Routes = typeof routes;
export type RouteName = keyof Routes;

/** Typed accessors for request/response shapes of a route. */
export type RouteBody<N extends RouteName> = Routes[N] extends { body: infer B extends z.ZodType } ? z.input<B> : never;
export type RouteResponse<N extends RouteName> = Routes[N]['responses'][keyof Routes[N]['responses']] extends infer S
  ? S extends z.ZodType
    ? z.output<S>
    : void
  : never;

export { PageQuery };
