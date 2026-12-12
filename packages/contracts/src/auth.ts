import { z } from 'zod';
import { Email, Password, Role, Timestamp, Uuid } from './common.js';

export const RegisterRequest = z
  .object({
    email: Email,
    password: Password,
    displayName: z.string().trim().min(1).max(100),
    workspaceName: z.string().trim().min(1).max(100).optional(),
  })
  .meta({ id: 'RegisterRequest' });

export const LoginRequest = z
  .object({ email: Email, password: z.string().min(1).max(256) })
  .meta({ id: 'LoginRequest' });

export const ChangePasswordRequest = z
  .object({ currentPassword: z.string().min(1).max(256), newPassword: Password })
  .meta({ id: 'ChangePasswordRequest' });

export const PasswordResetRequest = z.object({ email: Email }).meta({ id: 'PasswordResetRequest' });

export const PasswordResetConfirm = z
  .object({ token: z.string().min(20).max(200), newPassword: Password })
  .meta({ id: 'PasswordResetConfirm' });

export const WorkspaceMembership = z
  .object({ id: Uuid, name: z.string(), slug: z.string(), role: Role })
  .meta({ id: 'WorkspaceMembership' });

export const CurrentUser = z
  .object({
    user: z.object({ id: Uuid, email: z.string(), displayName: z.string(), createdAt: Timestamp }),
    workspaces: z.array(WorkspaceMembership),
    session: z.object({ id: Uuid, expiresAt: Timestamp }),
    csrfToken: z.string().describe('Send as the X-CSRF-Token header on state-changing requests.'),
  })
  .meta({ id: 'CurrentUser' });
export type CurrentUser = z.infer<typeof CurrentUser>;

export const SessionInfo = z
  .object({
    id: Uuid,
    current: z.boolean(),
    createdAt: Timestamp,
    lastSeenAt: Timestamp,
    expiresAt: Timestamp,
    ipAddress: z.string().nullable(),
    userAgent: z.string().nullable(),
  })
  .meta({ id: 'SessionInfo' });
