import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SIGNATURE_TOLERANCE_SECONDS } from '../../src/webhooks/webhook-ingress.controller.js';
import {
  Client,
  publishedWorkflow,
  startApp,
  WEBHOOK_DEFINITION,
  type TestApp,
} from '../support/harness.js';

let t: TestApp;
let c: Client;
let hook: { id: string; url: string; secret: string };
let workflowId: string;

const sign = (secret: string, body: string, ts = Math.floor(Date.now() / 1000)) =>
  `t=${ts},v1=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;

const deliver = (body: string, headers: Record<string, string> = {}, id = hook.id) =>
  t.fastify.inject({
    method: 'POST',
    url: `/api/v1/hooks/${id}?source=test`,
    headers: { 'content-type': 'application/json', ...headers },
    payload: body,
  });

beforeAll(async () => {
  t = await startApp({ EXECUTION_MAX_INPUT_BYTES: '4096' });
  c = new Client(t);
  await c.register();
  const pub = await publishedWorkflow(c, WEBHOOK_DEFINITION, 'Hooked');
  workflowId = pub.workflowId;
  hook = pub.publish.webhook!;
});
afterAll(() => t.close());

describe('webhook ingress', () => {
  it('returns the secret once at publish and stores it encrypted', async () => {
    expect(hook.secret).toMatch(/^ffwh_[A-Za-z0-9_-]{43}$/);
    expect(hook.url).toBe(`http://localhost:8080/api/v1/hooks/${hook.id}`);
    const row = await t.db.query('SELECT secret_ciphertext FROM webhook_endpoints WHERE id = $1', [
      hook.id,
    ]);
    expect(row.rows[0].secret_ciphertext.toString('utf8')).not.toContain(hook.secret);
    const listed = await c.get(
      `/api/v1/workspaces/${c.workspaceId}/workflows/${workflowId}/webhook`,
    );
    expect(listed.json().id).toBe(hook.id);
    expect(listed.body).not.toContain('ffwh_');
  });

  it('accepts a signed delivery and starts a webhook execution with sanitized trigger input', async () => {
    const body = JSON.stringify({ id: 7, type: 'order' });
    const res = await deliver(body, {
      'x-flowforge-signature': sign(hook.secret, body),
      'user-agent': 'tester',
      cookie: 'leak=1',
    });
    expect(res.statusCode).toBe(202);
    expect(res.json().duplicate).toBe(false);
    const exec = await t.db.query(
      'SELECT trigger_type, trigger_input, created_by FROM executions WHERE id = $1',
      [res.json().executionId],
    );
    expect(exec.rows[0]).toMatchObject({ trigger_type: 'webhook', created_by: null });
    expect(exec.rows[0].trigger_input.body).toEqual({ id: 7, type: 'order' });
    expect(exec.rows[0].trigger_input.query).toEqual({ source: 'test' });
    expect(exec.rows[0].trigger_input.headers).toEqual({
      'content-type': 'application/json',
      'user-agent': 'tester',
    });
  });

  it('rejects tampered bodies, wrong secrets, stale timestamps and malformed headers identically', async () => {
    const body = JSON.stringify({ id: 1 });
    // Stale/future timestamps sit well outside the tolerance. With a 1-second margin the "future"
    // case was flaky: the server's whole-second clock can tick between signing and delivery, which
    // leaves the timestamp exactly at the (inclusive) tolerance boundary, so it was accepted.
    const outside = SIGNATURE_TOLERANCE_SECONDS + 60;
    const now = Math.floor(Date.now() / 1000);
    const cases: Array<Record<string, string>> = [
      { 'x-flowforge-signature': sign(hook.secret, JSON.stringify({ id: 2 })) },
      { 'x-flowforge-signature': sign('ffwh_wrong', body) },
      { 'x-flowforge-signature': sign(hook.secret, body, now - outside) },
      { 'x-flowforge-signature': sign(hook.secret, body, now + outside) },
      { 'x-flowforge-signature': 'v1=deadbeef' },
      {},
    ];
    const bodies = new Set<string>();
    for (const headers of cases) {
      const res = await deliver(body, headers);
      expect(res.statusCode).toBe(401);
      bodies.add(JSON.stringify({ ...res.json(), requestId: undefined }));
    }
    expect(bodies.size).toBe(1);
    expect([...bodies][0]).not.toContain('timestamp');
  });

  it('deduplicates replays and Idempotency-Key retries', async () => {
    const body = JSON.stringify({ id: 99 });
    const signature = sign(hook.secret, body);
    const first = await deliver(body, { 'x-flowforge-signature': signature });
    const replay = await deliver(body, { 'x-flowforge-signature': signature });
    expect(replay.statusCode).toBe(202);
    expect(replay.json()).toEqual({ executionId: first.json().executionId, duplicate: true });

    const k1 = await deliver(body, {
      'x-flowforge-signature': sign(hook.secret, body, Math.floor(Date.now() / 1000) - 5),
      'idempotency-key': 'evt-1',
    });
    const k2 = await deliver(body, {
      'x-flowforge-signature': sign(hook.secret, body, Math.floor(Date.now() / 1000) - 1),
      'idempotency-key': 'evt-1',
    });
    expect(k2.json()).toEqual({ executionId: k1.json().executionId, duplicate: true });

    const burstBody = JSON.stringify({ id: 'burst' });
    const burstSig = sign(hook.secret, burstBody);
    const burst = await Promise.all(
      [0, 1, 2, 3].map(() => deliver(burstBody, { 'x-flowforge-signature': burstSig })),
    );
    expect(new Set(burst.map((r) => r.json().executionId)).size).toBe(1);
    expect(burst.filter((r) => !r.json().duplicate)).toHaveLength(1);
  });

  it('validates payloads only after authentication', async () => {
    const bad = '{not json';
    expect((await deliver(bad, {})).statusCode).toBe(401);
    expect(
      (await deliver(bad, { 'x-flowforge-signature': sign(hook.secret, bad) })).statusCode,
    ).toBe(400);
    const big = JSON.stringify({ blob: 'x'.repeat(5000) });
    expect(
      (await deliver(big, { 'x-flowforge-signature': sign(hook.secret, big) })).statusCode,
    ).toBe(413);
    const empty = await deliver('', { 'x-flowforge-signature': sign(hook.secret, '') });
    expect(empty.statusCode).toBe(202);
  });

  it('404s unknown and disabled endpoints and rotates secrets', async () => {
    const body = '{}';
    expect(
      (
        await deliver(
          body,
          { 'x-flowforge-signature': sign(hook.secret, body) },
          '0193e5d4-8b1a-7c2e-9f00-0123456789ab',
        )
      ).statusCode,
    ).toBe(404);
    expect(
      (await deliver(body, { 'x-flowforge-signature': sign(hook.secret, body) }, 'not-a-uuid'))
        .statusCode,
    ).toBe(404);
    const ws = c.workspaceId;
    await c.patch(`/api/v1/workspaces/${ws}/webhooks/${hook.id}`, { enabled: false });
    expect(
      (await deliver(body, { 'x-flowforge-signature': sign(hook.secret, body) })).statusCode,
    ).toBe(404);
    await c.patch(`/api/v1/workspaces/${ws}/webhooks/${hook.id}`, { enabled: true });
    const rotated = (
      await c.post(`/api/v1/workspaces/${ws}/webhooks/${hook.id}/rotate-secret`)
    ).json();
    expect(rotated.endpoint.secretVersion).toBe(2);
    expect(
      (await deliver('{"a":1}', { 'x-flowforge-signature': sign(hook.secret, '{"a":1}') }))
        .statusCode,
    ).toBe(401);
    expect(
      (await deliver('{"a":1}', { 'x-flowforge-signature': sign(rotated.secret, '{"a":1}') }))
        .statusCode,
    ).toBe(202);
    hook.secret = rotated.secret;
  });

  it('disables the endpoint when a new version drops the webhook trigger', async () => {
    const detail = (
      await c.get(`/api/v1/workspaces/${c.workspaceId}/workflows/${workflowId}`)
    ).json();
    const manual = {
      schemaVersion: 1,
      nodes: [{ id: 'trigger', type: 'manual_trigger', typeVersion: 1, config: {} }],
      edges: [],
    };
    const saved = await c.put(`/api/v1/workspaces/${c.workspaceId}/workflows/${workflowId}/draft`, {
      revision: detail.draft.revision,
      definition: manual,
    });
    await c.post(`/api/v1/workspaces/${c.workspaceId}/workflows/${workflowId}/publish`, {
      revision: saved.json().revision,
    });
    expect(
      (await deliver('{}', { 'x-flowforge-signature': sign(hook.secret, '{}') })).statusCode,
    ).toBe(404);
  });

  it('rate limits per endpoint', async () => {
    const limited = await startApp({ RATE_LIMIT_WEBHOOK_PER_MINUTE: '2' });
    try {
      const owner = new Client(limited);
      await owner.register();
      const h = (await publishedWorkflow(owner, WEBHOOK_DEFINITION)).publish.webhook!;
      const statuses: number[] = [];
      const ip = `10.77.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
      for (let i = 0; i < 4; i++) {
        const b = JSON.stringify({ i });
        statuses.push(
          (
            await limited.fastify.inject({
              method: 'POST',
              url: `/api/v1/hooks/${h.id}`,
              remoteAddress: ip,
              headers: {
                'content-type': 'application/json',
                'x-flowforge-signature': sign(h.secret, b),
              },
              payload: b,
            })
          ).statusCode,
        );
      }
      expect(statuses).toEqual([202, 202, 429, 429]);
    } finally {
      await limited.close();
    }
  });
});
