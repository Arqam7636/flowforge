import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Client,
  MANUAL_LOG_DEFINITION,
  publishedWorkflow,
  startApp,
  type TestApp,
} from '../support/harness.js';

let t: TestApp;
let c: Client;
let ws: string;
const base = () => `/api/v1/workspaces/${ws}/workflows`;

beforeAll(async () => {
  t = await startApp();
  c = new Client(t);
  await c.register();
  ws = c.workspaceId;
});
afterAll(() => t.close());

describe('workflow CRUD and listing', () => {
  it('creates with a default manual-trigger draft and lists with search, sort and cursors', async () => {
    for (const name of ['Alpha report', 'Beta sync', 'Gamma report', 'Delta 100%_done']) {
      expect((await c.post(base(), { name, description: `about ${name}` })).statusCode).toBe(201);
    }
    const created = await c.post(base(), { name: 'Epsilon' });
    expect(created.json().draft.definition.nodes[0].type).toBe('manual_trigger');
    expect(created.json().triggerType).toBe('manual');

    const search = await c.get(`${base()}?search=report`);
    expect(
      search
        .json()
        .items.map((w: { name: string }) => w.name)
        .sort(),
    ).toEqual(['Alpha report', 'Gamma report']);
    // Wildcards are literal: "%_" only matches the workflow that contains those characters.
    expect(
      (await c.get(`${base()}?search=${encodeURIComponent('%_')}`))
        .json()
        .items.map((w: { name: string }) => w.name),
    ).toEqual(['Delta 100%_done']);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { items: Array<{ name: string }>; nextCursor: string | null } = (
        await c.get(`${base()}?sort=name&limit=2${cursor ? `&cursor=${cursor}` : ''}`)
      ).json();
      seen.push(...page.items.map((w) => w.name));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([...seen].sort());
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBeGreaterThanOrEqual(5);
    expect((await c.get(`${base()}?cursor=garbage`)).statusCode).toBe(400);
  });

  it('treats SQL injection attempts as plain data', async () => {
    for (const payload of ["' OR 1=1 --", "x'); DROP TABLE workflows; --", '\\', '%']) {
      const res = await c.get(`${base()}?search=${encodeURIComponent(payload)}`);
      expect(res.statusCode).toBe(200);
    }
    const injected = await c.post(base(), { name: "Robert'); DROP TABLE users;--" });
    expect(injected.json().name).toBe("Robert'); DROP TABLE users;--");
    expect((await t.db.query('SELECT count(*) FROM users')).rows[0].count).not.toBe('0');
    expect(
      (
        await c.get(
          `/api/v1/workspaces/${ws}/executions?status=${encodeURIComponent("RUNNING' OR '1'='1")}`,
        )
      ).statusCode,
    ).toBe(400);
  });

  it('stores XSS payloads verbatim and serves them only as JSON with nosniff', async () => {
    const xss = '<img src=x onerror=alert(1)><script>alert(1)</script>';
    const res = await c.post(base(), { name: xss, description: xss });
    expect(res.json().name).toBe(xss);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('archives, restores and duplicates', async () => {
    const wf = (await c.post(base(), { name: 'Archivable' })).json();
    expect((await c.patch(`${base()}/${wf.id}`, { status: 'archived' })).json().status).toBe(
      'archived',
    );
    expect(
      (await c.get(`${base()}?status=archived`)).json().items.map((w: { id: string }) => w.id),
    ).toContain(wf.id);
    expect(
      (
        await c.put(`${base()}/${wf.id}/draft`, { revision: 1, definition: MANUAL_LOG_DEFINITION })
      ).json().code,
    ).toBe('workflow-archived');
    expect(
      (await c.patch(`${base()}/${wf.id}`, { status: 'active', name: 'Restored' })).json(),
    ).toMatchObject({ status: 'active', name: 'Restored' });
    const dup = await c.post(`${base()}/${wf.id}/duplicate`, {});
    expect(dup.json().name).toBe('Restored (copy)');
    const audit = await c.get(`/api/v1/workspaces/${ws}/audit-logs?action=workflow.archived`);
    expect(audit.json().items[0]).toMatchObject({ targetId: wf.id, actorType: 'user' });
  });
});

describe('drafts, validation and publishing', () => {
  it('uses optimistic concurrency for drafts', async () => {
    const wf = (await c.post(base(), { name: 'Concurrent' })).json();
    const first = await c.put(`${base()}/${wf.id}/draft`, {
      revision: 1,
      definition: MANUAL_LOG_DEFINITION,
      presentation: { nodes: { trigger: { x: 1, y: 2 } } },
    });
    expect(first.json()).toMatchObject({ revision: 2, validation: { valid: true } });
    const stale = await c.put(`${base()}/${wf.id}/draft`, {
      revision: 1,
      definition: MANUAL_LOG_DEFINITION,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: 'draft-revision-conflict', currentRevision: 2 });
    // Concurrent writers with the same base revision: exactly one wins.
    const racers = await Promise.all(
      [0, 1, 2, 3].map(() =>
        c.put(`${base()}/${wf.id}/draft`, { revision: 2, definition: MANUAL_LOG_DEFINITION }),
      ),
    );
    expect(racers.map((r) => r.statusCode).sort()).toEqual([200, 409, 409, 409]);
  });

  it('saves invalid drafts with feedback but refuses to publish them', async () => {
    const wf = (await c.post(base(), { name: 'Invalid' })).json();
    const cyclic = {
      schemaVersion: 1,
      nodes: [
        MANUAL_LOG_DEFINITION.nodes[0],
        { id: 'j', type: 'merge', typeVersion: 1, config: {} },
        { id: 'a', type: 'log', typeVersion: 1, config: { message: 'x' } },
      ],
      edges: [
        { id: 'e1', source: 'trigger', target: 'j', sourceHandle: 'out', targetHandle: 'in' },
        { id: 'e2', source: 'j', target: 'a', sourceHandle: 'out', targetHandle: 'in' },
        { id: 'e3', source: 'a', target: 'j', sourceHandle: 'out', targetHandle: 'in' },
      ],
    };
    const saved = await c.put(`${base()}/${wf.id}/draft`, { revision: 1, definition: cyclic });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().validation.errors.map((e: { code: string }) => e.code)).toContain('CYCLE');
    const validated = await c.post(`${base()}/${wf.id}/validate`, {});
    expect(validated.json().valid).toBe(false);
    const adHoc = await c.post(`${base()}/${wf.id}/validate`, {
      definition: MANUAL_LOG_DEFINITION,
    });
    expect(adHoc.json().valid).toBe(true);
    const pub = await c.post(`${base()}/${wf.id}/publish`, { revision: 2 });
    expect(pub.statusCode).toBe(422);
    expect(pub.json().code).toBe('workflow-invalid');
    expect(pub.json().errors.some((e: { code: string }) => e.code === 'CYCLE')).toBe(true);
    expect((await c.post(`${base()}/${wf.id}/publish`, { revision: 1 })).statusCode).toBe(409);
  });

  it('publishes immutable, gap-free versions even under concurrency', async () => {
    const { workflowId, revision } = await publishedWorkflow(c);
    const results = await Promise.all(
      [0, 1, 2, 3].map(() => c.post(`${base()}/${workflowId}/publish`, { revision })),
    );
    expect(results.every((r) => r.statusCode === 201)).toBe(true);
    const versions = (await c.get(`${base()}/${workflowId}/versions`))
      .json()
      .items.map((v: { version: number }) => v.version);
    expect(versions).toEqual([5, 4, 3, 2, 1]);
    const v1 = await t.db.query(
      'SELECT id FROM workflow_versions WHERE workflow_id = $1 AND version = 1',
      [workflowId],
    );
    await expect(
      t.db.query(`UPDATE workflow_versions SET definition = '{}' WHERE id = $1`, [v1.rows[0].id]),
    ).rejects.toThrow(/immutable/);
    const detail = (await c.get(`${base()}/${workflowId}/versions/1`)).json();
    expect(detail.definition).toEqual(MANUAL_LOG_DEFINITION);
    expect(detail.definitionHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await c.get(`${base()}/${workflowId}/versions/99`)).statusCode).toBe(404);
  });

  it('keeps existing executions bound to their version when the draft and versions change', async () => {
    const { workflowId, revision } = await publishedWorkflow(c);
    const exec = (
      await c.post(`${base()}/${workflowId}/executions`, { input: { name: 'Ada' } })
    ).json();
    expect(exec.workflowVersion).toBe(1);
    const changed = {
      ...MANUAL_LOG_DEFINITION,
      nodes: [
        MANUAL_LOG_DEFINITION.nodes[0],
        { id: 'log', type: 'log', typeVersion: 1, config: { message: 'changed' } },
      ],
    };
    const saved = await c.put(`${base()}/${workflowId}/draft`, { revision, definition: changed });
    await c.post(`${base()}/${workflowId}/publish`, { revision: saved.json().revision });
    const detail = (await c.get(`/api/v1/workspaces/${ws}/executions/${exec.id}`)).json();
    expect(detail.version.version).toBe(1);
    expect(detail.version.definition).toEqual(MANUAL_LOG_DEFINITION);
    expect(detail.triggerInput).toEqual({ body: { name: 'Ada' } });
    const latest = (await c.post(`${base()}/${workflowId}/executions`, { input: {} })).json();
    expect(latest.workflowVersion).toBe(2);
    const pinned = (
      await c.post(`${base()}/${workflowId}/executions`, { input: {}, version: 1 })
    ).json();
    expect(pinned.workflowVersion).toBe(1);
  });

  it('restores a version into a new draft revision', async () => {
    const { workflowId, revision } = await publishedWorkflow(c);
    await c.put(`${base()}/${workflowId}/draft`, {
      revision,
      definition: { schemaVersion: 1, nodes: [], edges: [] },
    });
    const restored = await c.post(`${base()}/${workflowId}/versions/1/restore`, {
      revision: revision + 1,
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().draft.definition).toEqual(MANUAL_LOG_DEFINITION);
    expect(restored.json().draft.revision).toBe(revision + 2);
    expect(restored.json().hasUnpublishedChanges).toBe(true);
  });

  it('manages schedules from published schedule triggers', async () => {
    const scheduleDef = {
      schemaVersion: 1,
      nodes: [
        {
          id: 'cron',
          type: 'schedule_trigger',
          typeVersion: 1,
          config: { cron: '0 9 * * 1-5', timezone: 'Europe/Berlin', missedRunPolicy: 'skip' },
        },
      ],
      edges: [],
    };
    const { workflowId, revision } = await publishedWorkflow(c, scheduleDef, 'Scheduled');
    const list = (await c.get(`/api/v1/workspaces/${ws}/schedules`)).json().items;
    const sched = list.find((s: { workflowId: string }) => s.workflowId === workflowId);
    expect(sched).toMatchObject({
      cronExpression: '0 9 * * 1-5',
      timezone: 'Europe/Berlin',
      missedRunPolicy: 'skip',
      enabled: true,
      nextFireAt: null,
    });
    await t.db.query(
      `UPDATE workflow_schedules SET next_fire_at = now() + interval '1 hour' WHERE id = $1`,
      [sched.id],
    );
    const disabled = await c.patch(`/api/v1/workspaces/${ws}/schedules/${sched.id}`, {
      enabled: false,
    });
    expect(disabled.json()).toMatchObject({ enabled: false, nextFireAt: null });
    const cfg = await t.db.query('SELECT config_version FROM workflow_schedules WHERE id = $1', [
      sched.id,
    ]);
    expect(cfg.rows[0].config_version).toBe(2);
    // Republishing without a schedule trigger removes the schedule.
    const saved = await c.put(`${base()}/${workflowId}/draft`, {
      revision,
      definition: MANUAL_LOG_DEFINITION,
    });
    await c.post(`${base()}/${workflowId}/publish`, { revision: saved.json().revision });
    const after = (await c.get(`/api/v1/workspaces/${ws}/schedules`)).json().items;
    expect(after.find((s: { workflowId: string }) => s.workflowId === workflowId)).toBeUndefined();
  });
});

describe('import and export', () => {
  it('round-trips through the export format and strips credentials', async () => {
    const def = {
      schemaVersion: 1,
      nodes: [
        MANUAL_LOG_DEFINITION.nodes[0],
        {
          id: 'call',
          type: 'http_request',
          typeVersion: 1,
          config: {
            method: 'GET',
            url: 'http://fixtures:8085/a',
            credentialId: '0193e5d4-8b1a-7c2e-9f00-0123456789ab',
            credentialPlacement: { in: 'header', name: 'X-Key' },
          },
        },
      ],
      edges: [
        { id: 'e1', source: 'trigger', target: 'call', sourceHandle: 'out', targetHandle: 'in' },
      ],
    };
    const { workflowId } = await publishedWorkflow(c, def, 'Exported');
    const doc = (await c.get(`${base()}/${workflowId}/export`)).json();
    expect(doc).toMatchObject({
      format: 'flowforge.workflow',
      exportVersion: 1,
      name: 'Exported',
      requiredCredentials: [{ nodeId: 'call', field: 'credentialId' }],
    });
    expect(JSON.stringify(doc)).not.toContain('0193e5d4-8b1a');
    const imported = await c.post(`${base()}/import`, { document: doc, name: 'Imported copy' });
    expect(imported.statusCode).toBe(201);
    expect(imported.json().name).toBe('Imported copy');
    expect(imported.json().draft.definition.nodes[1].config.credentialId).toBeUndefined();
    expect((await c.post(`${base()}/import`, { document: { format: 'other' } })).statusCode).toBe(
      400,
    );
  });
});

describe('execution creation', () => {
  it('writes the execution, first event and outbox row atomically', async () => {
    const { workflowId } = await publishedWorkflow(c);
    const exec = (await c.post(`${base()}/${workflowId}/executions`, { input: { n: 1 } })).json();
    expect(exec).toMatchObject({ status: 'QUEUED', triggerType: 'manual', workflowVersion: 1 });
    const row = await t.db.query(
      'SELECT status, event_seq, queue_expires_at > now() AS future FROM executions WHERE id = $1',
      [exec.id],
    );
    expect(row.rows[0]).toMatchObject({ status: 'QUEUED', event_seq: '1', future: true });
    const ev = await t.db.query('SELECT seq, type FROM execution_events WHERE execution_id = $1', [
      exec.id,
    ]);
    expect(ev.rows).toEqual([{ seq: '1', type: 'execution.queued' }]);
    const outbox = await t.db.query(
      'SELECT topic, payload FROM outbox_events WHERE execution_id = $1',
      [exec.id],
    );
    expect(outbox.rows).toEqual([
      {
        topic: 'execution.start',
        payload: { v: 1, type: 'execution.start', executionId: exec.id },
      },
    ]);
  });

  it('refuses unpublished/archived workflows and oversized input', async () => {
    const draftOnly = (await c.post(base(), { name: 'Never published' })).json();
    expect((await c.post(`${base()}/${draftOnly.id}/executions`, { input: {} })).json().code).toBe(
      'workflow-not-published',
    );
    const { workflowId } = await publishedWorkflow(c);
    const big = await c.post(`${base()}/${workflowId}/executions`, {
      input: { blob: 'x'.repeat(300_000) },
    });
    expect(big.statusCode).toBe(413);
    await c.patch(`${base()}/${workflowId}`, { status: 'archived' });
    expect((await c.post(`${base()}/${workflowId}/executions`, { input: {} })).json().code).toBe(
      'workflow-archived',
    );
  });

  it('rate limits execution creation per workspace', async () => {
    const limited = await startApp({ RATE_LIMIT_EXECUTIONS_PER_MINUTE: '2' });
    try {
      const u = new Client(limited);
      await u.register();
      const { workflowId } = await publishedWorkflow(u);
      const url = `/api/v1/workspaces/${u.workspaceId}/workflows/${workflowId}/executions`;
      const codes = [];
      for (let i = 0; i < 3; i++) codes.push((await u.post(url, { input: {} })).statusCode);
      expect(codes).toEqual([202, 202, 429]);
    } finally {
      await limited.close();
    }
  });

  it('honours Idempotency-Key: replay, mismatch and concurrent duplicates', async () => {
    const { workflowId } = await publishedWorkflow(c);
    const url = `${base()}/${workflowId}/executions`;
    const first = await c.post(url, { input: { a: 1 } }, { 'idempotency-key': 'order-42' });
    const replay = await c.post(url, { input: { a: 1 } }, { 'idempotency-key': 'order-42' });
    expect(replay.statusCode).toBe(202);
    expect(replay.json().id).toBe(first.json().id);
    const mismatch = await c.post(url, { input: { a: 2 } }, { 'idempotency-key': 'order-42' });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json().code).toBe('idempotency-key-reuse');
    const burst = await Promise.all(
      [0, 1, 2, 3, 4].map(() => c.post(url, { input: { b: 1 } }, { 'idempotency-key': 'burst-1' })),
    );
    expect(new Set(burst.map((r) => r.json().id)).size).toBe(1);
    const count = await t.db.query(
      'SELECT count(*)::int AS n FROM executions WHERE workflow_id = $1',
      [workflowId],
    );
    expect(count.rows[0].n).toBe(2);
    expect(
      (await c.post(url, { input: {} }, { 'idempotency-key': 'bad key with spaces' })).statusCode,
    ).toBe(400);
  });
});
