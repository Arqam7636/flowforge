import { hasPermission, routes, type Role, type RouteContract } from '@flowforge/contracts';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, startApp, type TestApp } from '../support/harness.js';

/**
 * Generated authorization matrix: every workspace-scoped route in the contract × every role.
 * Non-workspace path parameters are random UUIDs, so allowed calls end in a handler-level 404/400
 * (never mutating shared state) while denied calls must be stopped by the guard with 403.
 */
let t: TestApp;
const clients = {} as Record<Role, Client>;
let workspaceId: string;

beforeAll(async () => {
  t = await startApp();
  const owner = new Client(t);
  await owner.register();
  workspaceId = owner.workspaceId;
  clients.owner = owner;
  for (const role of ['admin', 'developer', 'viewer'] as const) {
    const c = new Client(t);
    const me = await c.register();
    await t.db.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)`,
      [workspaceId, me.user.id, role],
    );
    clients[role] = c;
  }
});
afterAll(() => t.close());

const workspaceRoutes = Object.values(routes as Record<string, RouteContract>).filter((r) =>
  r.path.startsWith('/workspaces/{workspaceId}'),
);

function urlFor(r: RouteContract): string {
  return `/api/v1${r.path}`
    .replace('{workspaceId}', workspaceId)
    .replace(/\{(\w+)\}/g, (_m, name: string) => (name === 'version' ? '1' : randomUUID()));
}

describe('RBAC matrix (generated from the route contracts)', () => {
  it('covers every workspace-scoped route', () =>
    expect(workspaceRoutes.length).toBeGreaterThan(35));

  const cases = workspaceRoutes.flatMap((r) =>
    (['owner', 'admin', 'developer', 'viewer'] as const).map(
      (role) => [r.operationId, role, r] as const,
    ),
  );

  it.each(cases)('%s as %s', async (_op, role, r) => {
    const headers: Record<string, string> = r.stream ? { 'last-event-id': '999999999' } : {};
    const res = await clients[role].request(
      r.method,
      urlFor(r),
      r.method === 'GET' || r.method === 'DELETE' ? undefined : {},
      headers,
    );
    const allowed = !r.permission || hasPermission(role, r.permission);
    if (allowed) {
      expect(
        [401, 403],
        `${r.operationId} should be allowed for ${role}: ${res.body}`,
      ).not.toContain(res.statusCode);
    } else {
      expect(res.statusCode, `${r.operationId} should be forbidden for ${role}`).toBe(403);
      expect(res.json().code).toBe('forbidden');
    }
  });

  it('returns 401 for every protected route without a session', async () => {
    const anon = new Client(t);
    for (const r of Object.values(routes as Record<string, RouteContract>).filter(
      (x) => x.auth === 'session',
    )) {
      const res = await anon.request(
        r.method,
        urlFor(r),
        r.method === 'GET' || r.method === 'DELETE' ? undefined : {},
      );
      expect(res.statusCode, r.operationId).toBe(401);
    }
  });
});

describe('role escalation', () => {
  it('prevents admins from creating owners/admins and members from changing themselves', async () => {
    const admin = clients.admin;
    const devId = clients.developer.me!.user.id;
    const toOwner = await admin.patch(`/api/v1/workspaces/${workspaceId}/members/${devId}`, {
      role: 'owner',
    });
    expect(toOwner.statusCode).toBe(400);
    const toAdmin = await admin.patch(`/api/v1/workspaces/${workspaceId}/members/${devId}`, {
      role: 'admin',
    });
    expect(toAdmin.statusCode).toBe(403);
    const self = await admin.patch(
      `/api/v1/workspaces/${workspaceId}/members/${admin.me!.user.id}`,
      { role: 'developer' },
    );
    expect(self.statusCode).toBe(403);
    const inviteAdmin = await admin.post(`/api/v1/workspaces/${workspaceId}/invitations`, {
      email: 'x@example.test',
      role: 'admin',
    });
    expect(inviteAdmin.statusCode).toBe(403);
    const removeOwner = await admin.delete(
      `/api/v1/workspaces/${workspaceId}/members/${clients.owner.me!.user.id}`,
    );
    expect(removeOwner.statusCode).toBe(409);
    const ownerTransfer = await admin.post(`/api/v1/workspaces/${workspaceId}/transfer-ownership`, {
      userId: admin.me!.user.id,
    });
    expect(ownerTransfer.statusCode).toBe(403);
  });

  it('owner can promote, demote and transfer ownership atomically', async () => {
    const owner = new Client(t);
    await owner.register();
    const ws = owner.workspaceId;
    const dev = new Client(t);
    const devMe = await dev.register();
    await t.db.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'developer')`,
      [ws, devMe.user.id],
    );
    expect(
      (
        await owner.patch(`/api/v1/workspaces/${ws}/members/${devMe.user.id}`, { role: 'admin' })
      ).json().role,
    ).toBe('admin');
    const sessionBefore = owner.cookie;
    const transfer = await owner.post(`/api/v1/workspaces/${ws}/transfer-ownership`, {
      userId: devMe.user.id,
    });
    expect(transfer.statusCode).toBe(200);
    const roles = Object.fromEntries(
      transfer.json().items.map((m: { userId: string; role: string }) => [m.userId, m.role]),
    );
    expect(roles[devMe.user.id]).toBe('owner');
    expect(roles[owner.me!.user.id]).toBe('admin');
    expect(owner.cookie).not.toBe(sessionBefore); // privilege change rotated the session
    await owner.refreshMe();
    expect(
      (
        await owner.post(`/api/v1/workspaces/${ws}/transfer-ownership`, {
          userId: owner.me!.user.id,
        })
      ).statusCode,
    ).toBe(403);
  });

  it('runs the invitation lifecycle with email binding', async () => {
    const owner = new Client(t);
    await owner.register();
    const ws = owner.workspaceId;
    const invitee = new Client(t);
    const inviteeMe = await invitee.register();
    const created = await owner.post(`/api/v1/workspaces/${ws}/invitations`, {
      email: inviteeMe.user.email,
      role: 'developer',
    });
    expect(created.statusCode).toBe(201);
    const token = decodeURIComponent(created.json().acceptUrl.split('token=')[1]);
    expect(
      (
        await owner.post(`/api/v1/workspaces/${ws}/invitations`, {
          email: inviteeMe.user.email,
          role: 'viewer',
        })
      ).statusCode,
    ).toBe(409);
    const stranger = new Client(t);
    await stranger.register();
    expect((await stranger.post('/api/v1/invitations/accept', { token })).statusCode).toBe(404);
    const accepted = await invitee.post('/api/v1/invitations/accept', { token });
    expect(accepted.json()).toMatchObject({ id: ws, role: 'developer' });
    expect((await invitee.post('/api/v1/invitations/accept', { token })).statusCode).toBe(404);
    expect((await owner.get(`/api/v1/workspaces/${ws}/invitations`)).json().items).toHaveLength(0);
    // Members can leave on their own.
    expect(
      (await invitee.delete(`/api/v1/workspaces/${ws}/members/${inviteeMe.user.id}`)).statusCode,
    ).toBe(204);
    expect((await invitee.get(`/api/v1/workspaces/${ws}`)).statusCode).toBe(404);
  });
});
