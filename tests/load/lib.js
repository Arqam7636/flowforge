// Shared helpers for k6 scenarios. Everything goes through the public API (/api/v1), so load
// tests exercise the same paths users do. Workflows only call the local fixture service so engine
// overhead is measured, not third-party latency.
import http from 'k6/http';
import { check, fail } from 'k6';
import crypto from 'k6/crypto';

export const BASE = __ENV.BASE_URL || 'http://localhost:8080';
export const API = `${BASE}/api/v1`;
// The API's CSRF origin check compares against PUBLIC_BASE_URL, which differs from the in-network address.
export const ORIGIN = __ENV.PUBLIC_ORIGIN || 'http://localhost:8080';

export function json(res) {
  try {
    return res.json();
  } catch (_e) {
    return null;
  }
}

/** Registers a fresh user (own workspace) and returns { csrf, workspaceId, headers }. */
export function registerSession(tag) {
  const email = `load-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e9)}@example.com`;
  const res = http.post(
    `${API}/auth/register`,
    JSON.stringify({ email, password: 'load-test-password-123', displayName: `Load ${tag}` }),
    { headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, tags: { name: 'register' } },
  );
  if (res.status !== 201) fail(`register failed: ${res.status} ${res.body}`);
  const me = json(res);
  // k6 cookie jars are per VU, so the session cookie is passed explicitly via setup data.
  const cookie = Object.entries(res.cookies)
    .map(([name, values]) => `${name}=${values[0].value}`)
    .join('; ');
  return {
    csrf: me.csrfToken,
    workspaceId: me.workspaces[0].id,
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': me.csrfToken,
      Origin: ORIGIN,
      Cookie: cookie,
    },
  };
}

export function createAndPublish(session, name, definition) {
  const h = { headers: session.headers };
  const created = http.post(
    `${API}/workspaces/${session.workspaceId}/workflows`,
    JSON.stringify({ name, definition }),
    { ...h, tags: { name: 'create_workflow' } },
  );
  if (created.status !== 201) fail(`create workflow failed: ${created.status} ${created.body}`);
  const wf = json(created);
  const pub = http.post(
    `${API}/workspaces/${session.workspaceId}/workflows/${wf.id}/publish`,
    JSON.stringify({ revision: wf.draft.revision }),
    { ...h, tags: { name: 'publish' } },
  );
  if (pub.status !== 201) fail(`publish failed: ${pub.status} ${pub.body}`);
  return { workflowId: wf.id, publish: json(pub) };
}

export function runWorkflow(session, workflowId, input) {
  const res = http.post(
    `${API}/workspaces/${session.workspaceId}/workflows/${workflowId}/executions`,
    JSON.stringify({ input }),
    {
      headers: {
        ...session.headers,
        'Idempotency-Key': crypto.md5(`${workflowId}-${__VU}-${__ITER}-${Math.random()}`, 'hex'),
      },
      tags: { name: 'create_execution' },
    },
  );
  const ok = check(res, { 'execution accepted (202)': (r) => r.status === 202 });
  if (!ok && __ENV.DEBUG)
    console.error(`create_execution ${res.status}: ${String(res.body).slice(0, 300)}`);
  return json(res);
}

export function signWebhook(secret, body) {
  const t = Math.floor(Date.now() / 1000);
  return `t=${t},v1=${crypto.hmac('sha256', secret, `${t}.${body}`, 'hex')}`;
}

const node = (id, type, config, extra = {}) => ({ id, type, typeVersion: 1, config, ...extra });
const edge = (id, source, target, sourceHandle = 'out') => ({
  id,
  source,
  target,
  sourceHandle,
  targetHandle: 'in',
});
const FIX = __ENV.FIXTURES_URL || 'http://fixtures:8085';

export const WORKFLOWS = {
  simple: {
    schemaVersion: 1,
    nodes: [
      node('trigger', 'manual_trigger', {}),
      node('shape', 'transform', { output: { id: '{{ $trigger.body.id }}' } }),
      node('log', 'log', { message: 'done {{ $nodes.shape.output.id }}' }),
    ],
    edges: [edge('e1', 'trigger', 'shape'), edge('e2', 'shape', 'log')],
  },
  branching: {
    schemaVersion: 1,
    nodes: [
      node('trigger', 'manual_trigger', {}),
      node('check', 'condition', {
        condition: { left: '{{ $trigger.body.amount }}', op: 'gt', right: 100 },
      }),
      node('big', 'log', { message: 'big' }),
      node('small', 'log', { message: 'small' }),
      node('join', 'merge', {}),
    ],
    edges: [
      edge('e1', 'trigger', 'check'),
      edge('e2', 'check', 'big', 'true'),
      edge('e3', 'check', 'small', 'false'),
      edge('e4', 'big', 'join'),
      edge('e5', 'small', 'join'),
    ],
  },
  parallel: {
    schemaVersion: 1,
    nodes: [
      node('trigger', 'manual_trigger', {}),
      node('a', 'http_request', { method: 'GET', url: `${FIX}/a` }),
      node('b', 'http_request', { method: 'GET', url: `${FIX}/b` }),
      node('c', 'http_request', { method: 'GET', url: `${FIX}/c` }),
      node('join', 'merge', {}),
    ],
    edges: [
      edge('e1', 'trigger', 'a'),
      edge('e2', 'trigger', 'b'),
      edge('e3', 'trigger', 'c'),
      edge('e4', 'a', 'join'),
      edge('e5', 'b', 'join'),
      edge('e6', 'c', 'join'),
    ],
    settings: { maxParallelNodes: 3 },
  },
  // Worker-bound workload for scaling tests: three parallel 200 ms calls per execution.
  parallel_slow: {
    schemaVersion: 1,
    nodes: [
      node('trigger', 'manual_trigger', {}),
      node('a', 'http_request', { method: 'GET', url: `${FIX}/slow?ms=200` }),
      node('b', 'http_request', { method: 'GET', url: `${FIX}/slow?ms=200` }),
      node('c', 'http_request', { method: 'GET', url: `${FIX}/slow?ms=200` }),
      node('join', 'merge', {}),
    ],
    edges: [
      edge('e1', 'trigger', 'a'),
      edge('e2', 'trigger', 'b'),
      edge('e3', 'trigger', 'c'),
      edge('e4', 'a', 'join'),
      edge('e5', 'b', 'join'),
      edge('e6', 'c', 'join'),
    ],
    settings: { maxParallelNodes: 3 },
  },
  webhook: {
    schemaVersion: 1,
    nodes: [
      node('hook', 'webhook_trigger', {}),
      node('log', 'log', { message: 'order {{ $trigger.body.id }}' }),
    ],
    edges: [edge('e1', 'hook', 'log')],
  },
};
