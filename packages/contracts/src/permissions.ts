import type { Role } from './common.js';

/**
 * Central permission matrix. The API enforces it on every route (`@RequirePermission`); the web
 * app reads it only to hide controls a user cannot use. Hiding is not authorization.
 */
export const PERMISSIONS = {
  'workspace.read': ['owner', 'admin', 'developer', 'viewer'],
  'workspace.update': ['owner', 'admin'],
  'workspace.transfer_ownership': ['owner'],
  'members.read': ['owner', 'admin', 'developer', 'viewer'],
  'members.manage': ['owner', 'admin'],
  'invitations.manage': ['owner', 'admin'],
  'workflows.read': ['owner', 'admin', 'developer', 'viewer'],
  'workflows.write': ['owner', 'admin', 'developer'],
  'workflows.publish': ['owner', 'admin', 'developer'],
  'workflows.archive': ['owner', 'admin', 'developer'],
  'executions.read': ['owner', 'admin', 'developer', 'viewer'],
  'executions.read_payloads': ['owner', 'admin', 'developer'],
  'executions.run': ['owner', 'admin', 'developer'],
  'executions.cancel': ['owner', 'admin', 'developer'],
  'credentials.read': ['owner', 'admin', 'developer'],
  'credentials.manage': ['owner', 'admin'],
  'webhooks.read': ['owner', 'admin', 'developer'],
  'webhooks.manage': ['owner', 'admin', 'developer'],
  'schedules.read': ['owner', 'admin', 'developer', 'viewer'],
  'schedules.manage': ['owner', 'admin', 'developer'],
  'audit.read': ['owner', 'admin'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function hasPermission(role: Role | null | undefined, permission: Permission): boolean {
  return (
    role !== null &&
    role !== undefined &&
    (PERMISSIONS[permission] as readonly Role[]).includes(role)
  );
}

/** Roles an actor may grant. Owners grant everything but `owner` (that is a transfer). */
export function assignableRoles(actor: Role): Role[] {
  if (actor === 'owner') return ['admin', 'developer', 'viewer'];
  if (actor === 'admin') return ['developer', 'viewer'];
  return [];
}
