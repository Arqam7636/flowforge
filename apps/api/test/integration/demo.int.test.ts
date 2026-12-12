import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { runDemoCleanup } from '../../src/cli/demo-cleanup-lib.js';
import { seed, SeedRefused } from '../../src/cli/seed-lib.js';
import { loadConfig } from '../../src/config/config.js';
import {
  Client,
  MANUAL_LOG_DEFINITION,
  publishedWorkflow,
  startApp,
  testEnv,
  WEBHOOK_DEFINITION,
  type TestApp,
} from '../support/harness.js';

const examplesDir = join(import.meta.dirname, '../../../../examples/workflows');
const demoEnv = {
  FLOWFORGE_ENV: 'demo',
  PUBLIC_BASE_URL: 'https://demo.flowforge.test',
  SMTP_URL: 'smtp://127.0.0.1:2525',
  SESSION_SECRET: randomBytes(32).toString('base64url'),
  FLOWFORGE_ENCRYPTION_KEYS: `demo:${randomBytes(32).toString('base64')}`,
  FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID: 'demo',
  DEMO_MAX_EXECUTIONS_PER_HOUR: '3',
  FLOWFORGE_SEED_DEMO: 'true',
};

let t: TestApp;
let showcaseId: string;

beforeAll(async () => {
  t = await startApp(demoEnv);
  showcaseId = (await seed(t.app, t.config, examplesDir, { runExamples: true })).workspaceId;
});
afterAll(() => t.close());

describe('public demo restrictions', () => {
  it('seeds a showcase where webhook/email examples stay unpublished, idempotently', async () => {
    const rows = await t.db.query(
      `SELECT name, latest_version FROM workflows WHERE workspace_id = $1 ORDER BY name`,
      [showcaseId],
    );
    expect(rows.rows).toHaveLength(5);
    const unpublished = rows.rows
      .filter((r) => r.latest_version === null)
      .map((r) => r.name)
      .sort();
    expect(unpublished).toEqual(['Customer webhook processing', 'Scheduled health check']);
    const again = await seed(t.app, t.config, examplesDir, { runExamples: true });
    expect(again).toMatchObject({ createdUsers: 0, importedWorkflows: 0, workspaceId: showcaseId });
    const execs = await t.db.query(
      `SELECT count(*)::int AS n FROM executions WHERE workspace_id = $1`,
      [showcaseId],
    );
    expect(execs.rows[0].n).toBe(3);
  });

  it('isolates each guest in a limited demo workspace and adds them to the showcase as viewer', async () => {
    const g = new Client(t);
    const me = await g.register();
    expect(me.workspaces.map((w) => w.role).sort()).toEqual(['owner', 'viewer']);
    const own = me.workspaces.find((w) => w.role === 'owner')!;
    const ws = (
      await t.db.query('SELECT is_demo, max_concurrent_executions FROM workspaces WHERE id = $1', [
        own.id,
      ])
    ).rows[0];
    expect(ws).toEqual({ is_demo: true, max_concurrent_executions: 2 });
    expect(me.workspaces.find((w) => w.role === 'viewer')!.id).toBe(showcaseId);
    const res = await g.get('/api/v1/auth/me');
    expect(res.headers['x-flowforge-mode']).toBe('demo');
    expect(res.cookies[0]?.name ?? t.config.cookieName).toBe('__Host-ff_session');
    // Showcase is read-only for guests.
    const wf = (await g.get(`/api/v1/workspaces/${showcaseId}/workflows`)).json().items[0];
    expect(
      (
        await g.post(`/api/v1/workspaces/${showcaseId}/workflows/${wf.id}/executions`, {
          input: {},
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await g.get(`/api/v1/workspaces/${showcaseId}/executions`)).json().items.length,
    ).toBeGreaterThan(0);
  });

  it('forbids extra workspaces, invitations and credentials', async () => {
    const g = new Client(t);
    await g.register();
    const ws = g.me!.workspaces.find((w) => w.role === 'owner')!.id;
    for (const res of [
      await g.post('/api/v1/workspaces', { name: 'second' }),
      await g.post(`/api/v1/workspaces/${ws}/invitations`, {
        email: 'x@example.test',
        role: 'viewer',
      }),
      await g.post(`/api/v1/workspaces/${ws}/credentials`, {
        name: 'k',
        data: { type: 'api_key', key: 'k' },
      }),
      await g.patch(`/api/v1/workspaces/${ws}`, { maxConcurrentExecutions: 500 }),
    ]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('demo-restricted');
    }
  });

  it('refuses to publish webhook triggers or email notifications', async () => {
    const g = new Client(t);
    await g.register();
    g.me!.workspaces.sort((a) => (a.role === 'owner' ? -1 : 1));
    await expect(publishedWorkflow(g, WEBHOOK_DEFINITION)).rejects.toThrow(/demo-restricted/);
    const email = {
      schemaVersion: 1,
      nodes: [
        MANUAL_LOG_DEFINITION.nodes[0],
        {
          id: 'mail',
          type: 'email_notification',
          typeVersion: 1,
          config: { to: ['a@example.com'], subject: 's', text: 't' },
        },
      ],
      edges: [
        { id: 'e1', source: 'trigger', target: 'mail', sourceHandle: 'out', targetHandle: 'in' },
      ],
    };
    await expect(publishedWorkflow(g, email)).rejects.toThrow(/422/);
  });

  it('enforces the hourly execution quota per workspace', async () => {
    const g = new Client(t);
    await g.register();
    g.me!.workspaces.sort((a) => (a.role === 'owner' ? -1 : 1));
    const { workflowId } = await publishedWorkflow(g);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++)
      statuses.push(
        (
          await g.post(`/api/v1/workspaces/${g.workspaceId}/workflows/${workflowId}/executions`, {
            input: {},
          })
        ).statusCode,
      );
    expect(statuses).toEqual([202, 202, 202, 429]);
    const last = await g.post(
      `/api/v1/workspaces/${g.workspaceId}/workflows/${workflowId}/executions`,
      { input: {} },
    );
    expect(last.json().code).toBe('quota-exceeded');
  });

  it('cleans up expired guests and only demo data', async () => {
    const old = new Client(t);
    const oldMe = await old.register();
    const fresh = new Client(t);
    const freshMe = await fresh.register();
    const oldWs = oldMe.workspaces.find((w) => w.role === 'owner')!.id;
    await t.db.query(`UPDATE users SET created_at = now() - interval '48 hours' WHERE id = $1`, [
      oldMe.user.id,
    ]);
    // An old non-demo user (e.g. an operator) must survive.
    const operator = await t.db.query(
      `INSERT INTO users (email, display_name, password_hash, created_at) VALUES ('op-' || gen_random_uuid() || '@example.test', 'Op', 'x', now() - interval '100 hours') RETURNING id`,
    );
    const opWs = await t.db.query(
      `INSERT INTO workspaces (name, slug) VALUES ('ops', 'ops-' || substr(md5(random()::text), 1, 8)) RETURNING id`,
    );
    await t.db.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [opWs.rows[0].id, operator.rows[0].id],
    );

    const first = await runDemoCleanup(t.db, 24, t.config.DEMO_SHOWCASE_WORKSPACE_SLUG);
    expect(first.users).toBeGreaterThanOrEqual(1);
    expect((await t.db.query('SELECT 1 FROM users WHERE id = $1', [oldMe.user.id])).rowCount).toBe(
      0,
    );
    expect((await t.db.query('SELECT 1 FROM workspaces WHERE id = $1', [oldWs])).rowCount).toBe(0);
    expect(
      (await t.db.query('SELECT 1 FROM users WHERE id = $1', [freshMe.user.id])).rowCount,
    ).toBe(1);
    expect(
      (await t.db.query('SELECT 1 FROM users WHERE id = $1', [operator.rows[0].id])).rowCount,
    ).toBe(1);
    expect(
      (await t.db.query('SELECT 1 FROM workspaces WHERE id = $1', [showcaseId])).rowCount,
    ).toBe(1);
    expect(await runDemoCleanup(t.db, 24, t.config.DEMO_SHOWCASE_WORKSPACE_SLUG)).toEqual({
      users: 0,
      workspaces: 0,
    });
  });
});

describe('seed guard rails', () => {
  it('refuses to seed without explicit opt-in or outside development/demo', async () => {
    const envs: Array<Record<string, string>> = [
      { FLOWFORGE_SEED_DEMO: 'false' },
      { FLOWFORGE_ENV: 'test', FLOWFORGE_SEED_DEMO: 'true' },
    ];
    for (const env of envs) {
      const config = loadConfig(testEnv(env));
      const ctx = await NestFactory.createApplicationContext(AppModule.forRoot(config), {
        logger: false,
      });
      try {
        await expect(seed(ctx, config, examplesDir)).rejects.toThrow(SeedRefused);
      } finally {
        await ctx.close();
      }
    }
  });
});
