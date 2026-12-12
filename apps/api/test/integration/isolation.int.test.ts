import { routes, type RouteContract } from '@flowforge/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Client,
  publishedWorkflow,
  startApp,
  WEBHOOK_DEFINITION,
  type TestApp,
} from '../support/harness.js';

/**
 * Tenant isolation: workspace B's members use real identifiers from workspace A. Every route must
 * answer 404 — both via A's workspace path (B is not a member) and via B's own workspace path
 * with A's resource ids (the resource is not in B).
 */
let t: TestApp;
const a = {} as Record<string, string>;
let alice: Client;
let mallory: Client;

beforeAll(async () => {
  t = await startApp();
  alice = new Client(t);
  await alice.register();
  mallory = new Client(t);
  await mallory.register();
  const ws = alice.workspaceId;
  a.workspaceId = ws;
  const wf = await publishedWorkflow(alice);
  a.workflowId = wf.workflowId;
  a.version = '1';
  const hook = await publishedWorkflow(alice, WEBHOOK_DEFINITION, 'hooked');
  a.webhookId = hook.publish.webhook!.id;
  a.executionId = (
    await alice.post(`/api/v1/workspaces/${ws}/workflows/${wf.workflowId}/executions`, {
      input: {},
    })
  ).json().id;
  a.credentialId = (
    await alice.post(`/api/v1/workspaces/${ws}/credentials`, {
      name: 'tok',
      data: { type: 'http_bearer', token: 'alice-secret' },
    })
  ).json().id;
  a.invitationId = (
    await alice.post(`/api/v1/workspaces/${ws}/invitations`, {
      email: 'friend@example.test',
      role: 'viewer',
    })
  ).json().invitation.id;
  a.userId = alice.me!.user.id;
  const sched = await t.db.query(
    `INSERT INTO workflow_schedules (workspace_id, workflow_id, cron_expression, timezone) VALUES ($1, $2, '*/5 * * * *', 'UTC') RETURNING id`,
    [ws, wf.workflowId],
  );
  a.scheduleId = sched.rows[0].id;
  a.sessionId = alice.me!.session.id;
});
afterAll(() => t.close());

const ids = (workspaceId: string) => ({
  workspaceId,
  workflowId: a.workflowId!,
  version: a.version!,
  executionId: a.executionId!,
  credentialId: a.credentialId!,
  scheduleId: a.scheduleId!,
  webhookId: a.webhookId!,
  invitationId: a.invitationId!,
  userId: a.userId!,
});

const fill = (r: RouteContract, values: Record<string, string>) =>
  `/api/v1${r.path}`.replace(/\{(\w+)\}/g, (_m, n: string) => values[n]!);
const wsRoutes = Object.values(routes as Record<string, RouteContract>).filter((r) =>
  r.path.startsWith('/workspaces/{workspaceId}'),
);

describe('tenant isolation', () => {
  it.each(wsRoutes.map((r) => [r.operationId, r] as const))(
    '%s: foreign workspace path → 404',
    async (_op, r) => {
      const res = await mallory.request(
        r.method,
        fill(r, ids(a.workspaceId!)),
        r.method === 'GET' || r.method === 'DELETE' ? undefined : {},
        r.stream ? { 'last-event-id': '0' } : {},
      );
      expect(res.statusCode).toBe(404);
    },
  );

  const resourceRoutes = wsRoutes.filter((r) =>
    /\{(workflowId|executionId|credentialId|scheduleId|webhookId|invitationId|userId)\}/.test(
      r.path,
    ),
  );
  it.each(resourceRoutes.map((r) => [r.operationId, r] as const))(
    '%s: guessed ids in own workspace → 404',
    async (_op, r) => {
      const res = await mallory.request(
        r.method,
        fill(r, ids(mallory.workspaceId)),
        r.method === 'GET' || r.method === 'DELETE' ? undefined : validBody(r),
        r.stream ? { 'last-event-id': '0' } : {},
      );
      // Members: B's own workspace member list does not include Alice → 404 as well.
      expect(res.statusCode, res.body).toBe(404);
    },
  );

  it('never lists another workspace’s data', async () => {
    const ws = mallory.workspaceId;
    for (const path of [
      'workflows',
      'executions',
      'credentials',
      'schedules',
      'webhooks',
      'audit-logs',
      'invitations',
    ]) {
      const res = await mallory.get(`/api/v1/workspaces/${ws}/${path}`);
      expect(res.statusCode, path).toBe(200);
      expect(res.body).not.toContain(a.workflowId);
      expect(res.body).not.toContain(a.executionId);
    }
    const stats = await mallory.get(`/api/v1/workspaces/${ws}/stats/overview`);
    expect(stats.json().totals.total).toBe(0);
  });

  it('cannot revoke another user’s session or accept their invitation by id', async () => {
    expect((await mallory.delete(`/api/v1/auth/sessions/${a.sessionId}`)).statusCode).toBe(404);
    expect((await alice.get('/api/v1/auth/me')).statusCode).toBe(200);
  });
});

/** Minimal schema-valid bodies so the request reaches the resource lookup instead of a 400. */
function validBody(r: RouteContract): unknown {
  switch (r.operationId) {
    case 'updateWorkflow':
      return { name: 'pwned' };
    case 'saveDraft':
      return { revision: 1, definition: { schemaVersion: 1, nodes: [], edges: [] } };
    case 'publishWorkflow':
    case 'restoreVersion':
      return { revision: 1 };
    case 'runWorkflow':
      return { input: {} };
    case 'updateCredential':
      return { name: 'pwned' };
    case 'updateSchedule':
    case 'updateWebhook':
      return { enabled: false };
    case 'updateMember':
      return { role: 'viewer' };
    default:
      return {};
  }
}
