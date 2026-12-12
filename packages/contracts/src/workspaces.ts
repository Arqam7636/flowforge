import { z } from 'zod';
import { Email, Role, Timestamp, Uuid } from './common.js';

const Slug = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/, 'Use lowercase letters, digits and dashes.');

export const Workspace = z
  .object({
    id: Uuid,
    name: z.string(),
    slug: z.string(),
    role: Role,
    maxConcurrentExecutions: z.number().int(),
    memberCount: z.number().int(),
    isDemo: z.boolean(),
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .meta({ id: 'Workspace' });
export type Workspace = z.infer<typeof Workspace>;

export const CreateWorkspaceRequest = z
  .object({ name: z.string().trim().min(1).max(100), slug: Slug.optional() })
  .meta({ id: 'CreateWorkspaceRequest' });

export const UpdateWorkspaceRequest = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    maxConcurrentExecutions: z.number().int().min(1).max(10000).optional(),
  })
  .meta({ id: 'UpdateWorkspaceRequest' });

export const Member = z
  .object({
    userId: Uuid,
    email: z.string(),
    displayName: z.string(),
    role: Role,
    joinedAt: Timestamp,
  })
  .meta({ id: 'Member' });

export const UpdateMemberRequest = z
  .object({ role: z.enum(['admin', 'developer', 'viewer']) })
  .meta({ id: 'UpdateMemberRequest' });

export const TransferOwnershipRequest = z
  .object({ userId: Uuid })
  .meta({ id: 'TransferOwnershipRequest' });

export const CreateInvitationRequest = z
  .object({ email: Email, role: z.enum(['admin', 'developer', 'viewer']) })
  .meta({ id: 'CreateInvitationRequest' });

export const Invitation = z
  .object({
    id: Uuid,
    email: z.string(),
    role: Role,
    invitedBy: z.string().nullable(),
    createdAt: Timestamp,
    expiresAt: Timestamp,
  })
  .meta({ id: 'Invitation' });

export const CreatedInvitation = z
  .object({
    invitation: Invitation,
    acceptUrl: z.string().describe('Shown once. Also emailed to the invitee.'),
  })
  .meta({ id: 'CreatedInvitation' });

export const AcceptInvitationRequest = z
  .object({ token: z.string().min(20).max(200) })
  .meta({ id: 'AcceptInvitationRequest' });
