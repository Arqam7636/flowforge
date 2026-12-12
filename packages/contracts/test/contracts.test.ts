import { describe, expect, it } from 'vitest';
import {
  assignableRoles,
  buildOpenApi,
  CredentialData,
  hasPermission,
  ListExecutionsQuery,
  routes,
} from '../src/index.js';

describe('permission matrix', () => {
  it('lets viewers read but never mutate or execute', () => {
    expect(hasPermission('viewer', 'workflows.read')).toBe(true);
    for (const p of [
      'workflows.write',
      'workflows.publish',
      'executions.run',
      'executions.cancel',
      'credentials.read',
      'credentials.manage',
      'members.manage',
      'audit.read',
    ] as const) {
      expect(hasPermission('viewer', p)).toBe(false);
    }
  });
  it('reserves ownership transfer for owners and credential management for admins+', () => {
    expect(hasPermission('admin', 'workspace.transfer_ownership')).toBe(false);
    expect(hasPermission('owner', 'workspace.transfer_ownership')).toBe(true);
    expect(hasPermission('developer', 'credentials.manage')).toBe(false);
    expect(hasPermission(null, 'workspace.read')).toBe(false);
  });
  it('limits role grants', () => {
    expect(assignableRoles('owner')).not.toContain('owner');
    expect(assignableRoles('admin')).toEqual(['developer', 'viewer']);
    expect(assignableRoles('developer')).toEqual([]);
  });
});

describe('contracts', () => {
  it('every operation id is unique and every workspace route declares a permission', () => {
    const all = Object.values(routes);
    expect(new Set(all.map((r) => r.operationId)).size).toBe(all.length);
    for (const r of all) {
      if (r.path.startsWith('/workspaces/{workspaceId}'))
        expect(r.permission, r.operationId).toBeDefined();
    }
  });
  it('parses comma-separated status filters', () => {
    expect(ListExecutionsQuery.parse({ status: 'FAILED,RUNNING' }).status).toEqual([
      'FAILED',
      'RUNNING',
    ]);
    expect(() => ListExecutionsQuery.parse({ status: 'NOPE' })).toThrow();
  });
  it('rejects credential payloads that do not match their type', () => {
    expect(CredentialData.safeParse({ type: 'http_basic', username: 'a' }).success).toBe(false);
    expect(CredentialData.safeParse({ type: 'http_bearer', token: 't' }).success).toBe(true);
  });
  it('builds an OpenAPI 3.1 document whose $refs all resolve', () => {
    const doc = buildOpenApi('test') as {
      openapi: string;
      components: { schemas: Record<string, unknown> };
    };
    expect(doc.openapi).toBe('3.1.0');
    const refs = [
      ...JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g),
    ].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThan(50);
    for (const ref of refs) expect(doc.components.schemas, ref).toHaveProperty(ref);
  });
});
