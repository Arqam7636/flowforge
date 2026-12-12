import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { Client, publishedWorkflow, startApp, type TestApp } from '../support/harness.js';

let t: TestApp;
let c: Client;
let ws: string;
let workflowId: string;
let baseUrl: string;
const redis = new Redis(inject('redisUrl'));

beforeAll(async () => {
  t = await startApp({ SSE_HEARTBEAT_SECONDS: '1', SSE_SESSION_RECHECK_SECONDS: '1' });
  await t.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = t.fastify.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
  c = new Client(t);
  await c.register();
  ws = c.workspaceId;
  workflowId = (await publishedWorkflow(c)).workflowId;
});
afterAll(async () => {
  redis.disconnect();
  await t.close();
});

const run = async (input: unknown = {}) =>
  (
    await c.post(`/api/v1/workspaces/${ws}/workflows/${workflowId}/executions`, { input })
  ).json() as { id: string };

/** Simulates engine writes under the execution lock, exactly as the orchestrator would. */
async function engineEvent(
  executionId: string,
  type: string,
  extra: { status?: string; nodeId?: string } = {},
) {
  const client = await t.db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM executions WHERE id = $1 FOR UPDATE', [executionId]);
    if (extra.status === 'RUNNING')
      await client.query(
        `UPDATE executions SET status = 'RUNNING', started_at = now(), deadline_at = now() + interval '1 hour' WHERE id = $1`,
        [executionId],
      );
    if (extra.status === 'SUCCEEDED')
      await client.query(
        `UPDATE executions SET status = 'SUCCEEDED', finished_at = now() WHERE id = $1`,
        [executionId],
      );
    const seq = (
      await client.query(
        'UPDATE executions SET event_seq = event_seq + 1 WHERE id = $1 RETURNING event_seq',
        [executionId],
      )
    ).rows[0].event_seq;
    await client.query(
      `INSERT INTO execution_events (execution_id, seq, workspace_id, type, node_id, payload) VALUES ($1, $2, $3, $4, $5, '{}')`,
      [executionId, seq, ws, type, extra.nodeId ?? null],
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  await redis.publish('ff:execution-events', executionId);
}

describe('execution history', () => {
  it('lists with filters and cursor pagination, newest first', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await run({ i })).id);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { items: Array<{ id: string }>; nextCursor: string | null } = (
        await c.get(
          `/api/v1/workspaces/${ws}/executions?workflowId=${workflowId}&limit=2${cursor ? `&cursor=${cursor}` : ''}`,
        )
      ).json();
      seen.push(...page.items.map((e) => e.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen.slice(0, 5)).toEqual([...ids].reverse());
    expect((await c.get(`/api/v1/workspaces/${ws}/executions?status=FAILED`)).json().items).toEqual(
      [],
    );
    expect(
      (
        await c.get(`/api/v1/workspaces/${ws}/executions?status=QUEUED,RUNNING&triggerType=manual`)
      ).json().items.length,
    ).toBeGreaterThanOrEqual(5);
    const byPrefix = (
      await c.get(`/api/v1/workspaces/${ws}/executions?search=${ids[0]!.slice(0, 13)}`)
    ).json().items;
    expect(byPrefix.map((e: { id: string }) => e.id)).toContain(ids[0]);
    const future = new Date(Date.now() + 3600_000).toISOString();
    expect(
      (await c.get(`/api/v1/workspaces/${ws}/executions?from=${encodeURIComponent(future)}`)).json()
        .items,
    ).toEqual([]);
  });

  it('returns node states, attempts and outputs, hiding payloads from viewers', async () => {
    const exec = await run({ secret: 'payload' });
    const node = await t.db.query(
      `INSERT INTO node_executions (execution_id, workspace_id, node_id, node_type, type_version, state, attempt, max_attempts, started_at, finished_at, output, propagated_at)
       VALUES ($1, $2, 'log', 'log', 1, 'SUCCEEDED', 1, 3, now() - interval '2 seconds', now(), $3, now()) RETURNING id`,
      [exec.id, ws, JSON.stringify({ message: 'x'.repeat(70_000) })],
    );
    await t.db.query(
      `INSERT INTO node_attempts (node_execution_id, execution_id, node_id, attempt, fencing_token, worker_id, status, error_class, error, finished_at)
       VALUES ($1, $2, 'log', 1, 1, 'worker-a', 'FAILED', 'retryable', '{"code":"http-503","message":"Service unavailable"}', now())`,
      [node.rows[0].id, exec.id],
    );
    const nodes = (await c.get(`/api/v1/workspaces/${ws}/executions/${exec.id}/nodes`)).json()
      .items;
    expect(nodes[0]).toMatchObject({
      nodeId: 'log',
      state: 'SUCCEEDED',
      attempt: 1,
      maxAttempts: 3,
      outputTruncated: true,
    });
    expect(nodes[0].durationMs).toBeGreaterThanOrEqual(1900);
    expect(nodes[0].attempts[0]).toMatchObject({
      attempt: 1,
      status: 'FAILED',
      errorClass: 'retryable',
      error: { code: 'http-503', message: 'Service unavailable', nodeId: 'log' },
    });

    const viewer = new Client(t);
    const vme = await viewer.register();
    await t.db.query(
      `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'viewer')`,
      [ws, vme.user.id],
    );
    const viewerNodes = (
      await viewer.get(`/api/v1/workspaces/${ws}/executions/${exec.id}/nodes`)
    ).json().items;
    expect(viewerNodes[0].output).toBeNull();
    expect(
      (await viewer.get(`/api/v1/workspaces/${ws}/executions/${exec.id}`)).json().triggerInput,
    ).toBeNull();
    expect(
      (await viewer.post(`/api/v1/workspaces/${ws}/executions/${exec.id}/cancel`)).statusCode,
    ).toBe(403);
  });

  it('pages through persisted events', async () => {
    const exec = await run();
    for (const type of ['execution.started', 'node.ready', 'node.started'])
      await engineEvent(exec.id, type, type === 'execution.started' ? { status: 'RUNNING' } : {});
    const first = (
      await c.get(`/api/v1/workspaces/${ws}/executions/${exec.id}/events?after=0&limit=2`)
    ).json();
    expect(first.items.map((e: { seq: number }) => e.seq)).toEqual([1, 2]);
    expect(first).toMatchObject({ nextAfter: 2, hasMore: true });
    const rest = (
      await c.get(`/api/v1/workspaces/${ws}/executions/${exec.id}/events?after=2`)
    ).json();
    expect(rest.items.map((e: { type: string }) => e.type)).toEqual(['node.ready', 'node.started']);
    expect(rest.hasMore).toBe(false);
  });
});

describe('cancellation and re-runs', () => {
  it('cancels a queued execution immediately', async () => {
    const exec = await run();
    const res = await c.post(`/api/v1/workspaces/${ws}/executions/${exec.id}/cancel`);
    expect(res.statusCode).toBe(202);
    expect(res.json().status).toBe('CANCELLED');
    const again = await c.post(`/api/v1/workspaces/${ws}/executions/${exec.id}/cancel`);
    expect(again.json().code).toBe('execution-finished');
  });

  it('moves a running execution to CANCELLING with a durable cancel message', async () => {
    const exec = await run();
    await engineEvent(exec.id, 'execution.started', { status: 'RUNNING' });
    const res = await c.post(`/api/v1/workspaces/${ws}/executions/${exec.id}/cancel`);
    expect(res.json().status).toBe('CANCELLING');
    const outbox = await t.db.query(
      `SELECT topic FROM outbox_events WHERE execution_id = $1 ORDER BY id`,
      [exec.id],
    );
    expect(outbox.rows.map((r) => r.topic)).toEqual(['execution.start', 'execution.cancel']);
    expect((await c.post(`/api/v1/workspaces/${ws}/executions/${exec.id}/cancel`)).statusCode).toBe(
      202,
    );
    const types = (await c.get(`/api/v1/workspaces/${ws}/executions/${exec.id}/events`))
      .json()
      .items.map((e: { type: string }) => e.type);
    expect(types).toEqual(['execution.queued', 'execution.started', 'execution.cancel_requested']);
  });

  it('refuses to cancel an execution that is already stopping for another reason', async () => {
    const exec = await run();
    await engineEvent(exec.id, 'execution.started', { status: 'RUNNING' });
    await t.db.query(`UPDATE executions SET stop_reason = 'FAILED' WHERE id = $1`, [exec.id]);
    const res = await c.post(`/api/v1/workspaces/${ws}/executions/${exec.id}/cancel`);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('execution-already-stopping');
  });

  it('re-runs as a new execution with the same version and input', async () => {
    const exec = await run({ customer: 7 });
    const rerun = await c.post(`/api/v1/workspaces/${ws}/executions/${exec.id}/rerun`);
    expect(rerun.statusCode).toBe(202);
    expect(rerun.json()).toMatchObject({
      rerunOfExecutionId: exec.id,
      status: 'QUEUED',
      workflowVersion: 1,
    });
    const detail = (await c.get(`/api/v1/workspaces/${ws}/executions/${rerun.json().id}`)).json();
    expect(detail.triggerInput).toEqual({ body: { customer: 7 } });
  });
});

describe('Server-Sent Events', () => {
  async function openStream(executionId: string, headers: Record<string, string> = {}) {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/v1/workspaces/${ws}/executions/${executionId}/stream`, {
      headers: { cookie: c.cookie!, ...headers },
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    let buffer = '';
    const decoder = new TextDecoder();
    const until = async (predicate: (text: string) => boolean, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(buffer)) {
        if (Date.now() > deadline) throw new Error(`timeout; got: ${buffer}`);
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value);
      }
      return buffer;
    };
    return { res, until, close: () => controller.abort(), text: () => buffer };
  }

  it('replays history, streams live events, sends heartbeats and ends after the terminal event', async () => {
    const exec = await run();
    await engineEvent(exec.id, 'execution.started', { status: 'RUNNING' });
    const s = await openStream(exec.id);
    expect(s.res.headers.get('content-type')).toContain('text/event-stream');
    expect(s.res.headers.get('x-accel-buffering')).toBe('no');
    await s.until((x) => x.includes('id: 2'));
    await engineEvent(exec.id, 'node.started', { nodeId: 'log' });
    await s.until((x) => x.includes('id: 3'));
    await s.until((x) => x.includes('event: heartbeat'), 3000);
    await engineEvent(exec.id, 'execution.succeeded', { status: 'SUCCEEDED' });
    const all = await s.until((x) => x.includes('event: end'));
    const seqs = [...all.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(seqs).toEqual([1, 2, 3, 4]);
    expect(all).toContain('"type":"execution.succeeded"');
  });

  it('resumes after Last-Event-ID without duplicates', async () => {
    const exec = await run();
    await engineEvent(exec.id, 'execution.started', { status: 'RUNNING' });
    await engineEvent(exec.id, 'node.started', { nodeId: 'log' });
    await engineEvent(exec.id, 'execution.succeeded', { status: 'SUCCEEDED' });
    const s = await openStream(exec.id, { 'last-event-id': '2' });
    const all = await s.until((x) => x.includes('event: end'));
    expect([...all.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))).toEqual([3, 4]);
  });

  it('tells clients to reload when the cursor is outside retained history', async () => {
    const exec = await run();
    const ahead = await openStream(exec.id, { 'last-event-id': '50' });
    expect(await ahead.until((x) => x.includes('event: reset'))).toContain('cursor-out-of-range');
    await engineEvent(exec.id, 'execution.started', { status: 'RUNNING' });
    await engineEvent(exec.id, 'node.started');
    await engineEvent(exec.id, 'node.succeeded');
    await t.db.query('DELETE FROM execution_events WHERE execution_id = $1 AND seq < 3', [exec.id]);
    const behind = await openStream(exec.id, { 'last-event-id': '1' });
    expect(await behind.until((x) => x.includes('event: reset'))).toBeTruthy();
    expect(
      (
        await fetch(`${baseUrl}/api/v1/workspaces/${ws}/executions/${exec.id}/stream?after=abc`, {
          headers: { cookie: c.cookie! },
        })
      ).status,
    ).toBe(400);
  });

  it('requires authorization and closes when the session is revoked', async () => {
    const exec = await run();
    expect(
      (await fetch(`${baseUrl}/api/v1/workspaces/${ws}/executions/${exec.id}/stream`)).status,
    ).toBe(401);
    const outsider = new Client(t);
    await outsider.register();
    expect(
      (
        await fetch(`${baseUrl}/api/v1/workspaces/${ws}/executions/${exec.id}/stream`, {
          headers: { cookie: outsider.cookie! },
        })
      ).status,
    ).toBe(404);

    // A second session of the same user streams until that session is revoked.
    const other = new Client(t);
    const otherMe = await other.login(c.me!.user.email);
    const s = await fetch(`${baseUrl}/api/v1/workspaces/${ws}/executions/${exec.id}/stream`, {
      headers: { cookie: other.cookie! },
    });
    expect(s.status).toBe(200);
    await c.delete(`/api/v1/auth/sessions/${otherMe.session.id}`);
    const started = Date.now();
    const reader = s.body!.getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
      if (Date.now() - started > 10_000) throw new Error('stream not closed after revocation');
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('enforces the per-user connection cap', async () => {
    const capped = await startApp({ SSE_MAX_CONNECTIONS_PER_USER: '1' });
    await capped.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const port = (capped.fastify.server.address() as { port: number }).port;
      const exec = await run();
      const url = `http://127.0.0.1:${port}/api/v1/workspaces/${ws}/executions/${exec.id}/stream`;
      const ctrl = new AbortController();
      const first = await fetch(url, { headers: { cookie: c.cookie! }, signal: ctrl.signal });
      expect(first.status).toBe(200);
      const second = await fetch(url, { headers: { cookie: c.cookie! } });
      expect(second.status).toBe(429);
      ctrl.abort();
    } finally {
      await capped.close();
    }
  });
});

describe('overview statistics', () => {
  it('computes totals, success rate, percentiles and zero-filled buckets from stored executions', async () => {
    const fresh = new Client(t);
    await fresh.register();
    const fws = fresh.workspaceId;
    const wf = (await publishedWorkflow(fresh)).workflowId;
    const ids: string[] = [];
    for (let i = 0; i < 4; i++)
      ids.push(
        (
          await fresh.post(`/api/v1/workspaces/${fws}/workflows/${wf}/executions`, { input: {} })
        ).json().id,
      );
    const finish = (id: string, status: string, ms: number) =>
      t.db
        .query(
          `UPDATE executions SET status = 'RUNNING', started_at = now() - make_interval(secs => $2::float / 1000) WHERE id = $1;`,
          [id, ms],
        )
        .then(() =>
          t.db.query(
            `UPDATE executions SET status = $2, stop_reason = CASE WHEN $2 = 'FAILED' THEN 'FAILED' END, finished_at = now() WHERE id = $1`,
            [id, status],
          ),
        );
    await finish(ids[0]!, 'SUCCEEDED', 1000);
    await finish(ids[1]!, 'SUCCEEDED', 3000);
    await finish(ids[2]!, 'FAILED', 2000);
    const stats = (await fresh.get(`/api/v1/workspaces/${fws}/stats/overview?range=24h`)).json();
    expect(stats.totals).toMatchObject({ total: 4, succeeded: 2, failed: 1, active: 1 });
    expect(stats.successRate).toBeCloseTo(2 / 3);
    expect(stats.durationMs.p50).toBeGreaterThanOrEqual(1900);
    expect(stats.durationMs.p50).toBeLessThanOrEqual(2100);
    expect(stats.timeseries).toHaveLength(24);
    expect(
      stats.timeseries.reduce((n: number, b: { succeeded: number }) => n + b.succeeded, 0),
    ).toBe(2);
    expect(stats.recentExecutions).toHaveLength(4);
    expect(
      (await fresh.get(`/api/v1/workspaces/${fws}/stats/overview?range=30d`)).json().timeseries,
    ).toHaveLength(30);
  });
});
