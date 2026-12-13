#!/usr/bin/env node
// Fault-injection suite. Runs against the compose stack started by tests/resilience/run.sh
// (COMPOSE_FILE includes compose.resilience.yaml). Each scenario injects a real fault — killing
// containers, stopping PostgreSQL/Redis, deleting Redis streams, replaying messages, or enabling an
// engine fault-injection point — and then asserts the documented guarantees
// (docs/architecture/execution-semantics.md) through the public API and direct SQL.
//
//   node tests/resilience/run.mjs                 # all scenarios
//   node tests/resilience/run.mjs redis-message-loss duplicate-messages
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:8080';
const API = `${BASE}/api/v1`;
const FIXTURES = process.env.FIXTURES_HOST_URL ?? 'http://localhost:8085';
const FIX_INTERNAL = 'http://fixtures:8085';

// All commands run without a shell (argument arrays): values read from Redis or the API can never
// be interpreted as shell syntax.
const exec = (file, args, opts = {}) =>
  execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
const dc = (args, env = {}) =>
  exec('docker', ['compose', ...args.split(/\s+/).filter(Boolean)], {
    env: { ...process.env, ...env },
  });
const sql = (q) =>
  exec(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'flowforge',
      '-d',
      'flowforge',
      '-At',
      '-v',
      'ON_ERROR_STOP=1',
    ],
    {
      input: q,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
const redis = (...args) => exec('docker', ['compose', 'exec', '-T', 'redis', 'redis-cli', ...args]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

class AssertionFailure extends Error {}
function assert(cond, message) {
  if (!cond) throw new AssertionFailure(message);
}

async function waitFor(label, fn, timeoutMs = 60_000, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    await sleep(intervalMs);
  }
  throw new AssertionFailure(
    `timed out waiting for ${label} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`,
  );
}

// ---- API client (session cookie + CSRF, like the browser) ------------------------------------
class Client {
  cookie = '';
  csrf = '';
  workspaceId = '';

  async req(method, path, body, headers = {}) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(this.cookie ? { Cookie: this.cookie } : {}),
        ...(method !== 'GET' ? { 'X-CSRF-Token': this.csrf, Origin: BASE } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.getSetCookie?.() ?? [];
    for (const c of setCookie) if (/session/i.test(c)) this.cookie = c.split(';')[0];
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
    return data;
  }

  async register() {
    const me = await this.req('POST', '/auth/register', {
      email: `resilience-${randomUUID().slice(0, 8)}@example.com`,
      password: 'resilience-password-123',
      displayName: 'Resilience Suite',
    });
    this.csrf = me.csrfToken;
    this.workspaceId = me.workspaces[0].id;
    await this.req('PATCH', `/workspaces/${this.workspaceId}`, { maxConcurrentExecutions: 200 });
  }

  ws(path) {
    return `/workspaces/${this.workspaceId}${path}`;
  }

  async publish(name, definition) {
    const wf = await this.req('POST', this.ws('/workflows'), { name, definition });
    const pub = await this.req('POST', this.ws(`/workflows/${wf.id}/publish`), {
      revision: wf.draft.revision,
    });
    return { id: wf.id, publish: pub };
  }

  run(workflowId, input = {}) {
    return this.req(
      'POST',
      this.ws(`/workflows/${workflowId}/executions`),
      { input },
      { 'Idempotency-Key': randomUUID() },
    );
  }

  execution(id) {
    return this.req('GET', this.ws(`/executions/${id}`));
  }

  async nodes(id) {
    return (await this.req('GET', this.ws(`/executions/${id}/nodes`))).items;
  }

  async node(id, nodeId) {
    return (await this.nodes(id)).find((n) => n.nodeId === nodeId);
  }

  async events(id) {
    return (await this.req('GET', this.ws(`/executions/${id}/events?limit=500`))).items;
  }

  async waitTerminal(id, timeoutMs = 90_000) {
    return waitFor(
      `execution ${id} terminal`,
      async () => {
        const e = await this.execution(id);
        return ['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(e.status) ? e : null;
      },
      timeoutMs,
    );
  }

  waitNodeState(id, nodeId, states, timeoutMs = 60_000) {
    return waitFor(
      `${nodeId} in ${states}`,
      async () => {
        const n = await this.node(id, nodeId);
        return n && states.includes(n.state) ? n : null;
      },
      timeoutMs,
      250,
    );
  }
}

// ---- Workflow builders -----------------------------------------------------------------------
const n = (id, type, config, extra = {}) => ({ id, type, typeVersion: 1, config, ...extra });
const e = (id, source, target, sourceHandle = 'out') => ({
  id,
  source,
  target,
  sourceHandle,
  targetHandle: 'in',
});
const chain = (...nodes) => ({
  schemaVersion: 1,
  nodes: [n('trigger', 'manual_trigger', {}), ...nodes],
  edges: nodes.map((node, i) => e(`e${i + 1}`, i === 0 ? 'trigger' : nodes[i - 1].id, node.id)),
});
const httpGet = (id, url, extra = {}) =>
  n(
    id,
    'http_request',
    { method: 'GET', url },
    {
      timeoutMs: 30_000,
      retryPolicy: { maxAttempts: 3, initialDelayMs: 500, maxDelayMs: 2000 },
      ...extra,
    },
  );
const logNode = (id = 'log') => n(id, 'log', { message: 'done' });

const eventCount = (events, type, nodeId) =>
  events.filter((ev) => ev.type === type && (nodeId === undefined || ev.nodeId === nodeId)).length;

async function setWorkerFault(value) {
  dc('up -d --wait worker', { WORKER_FAULT_INJECTION: value });
}
async function setOrchestratorFault(value) {
  dc('up -d --wait orchestrator', { ORCH_FAULT_INJECTION: value });
}

// ---- Scenarios -------------------------------------------------------------------------------
const scenarios = {
  async 'worker-killed-mid-node'(c) {
    const wf = await c.publish(
      'kill worker mid node',
      chain(httpGet('slow', `${FIX_INTERNAL}/slow?ms=8000`), logNode()),
    );
    const ex = await c.run(wf.id);
    await c.waitNodeState(ex.id, 'slow', ['RUNNING']);
    log('worker running slow node; SIGKILL worker');
    dc('kill -s SIGKILL worker');
    dc('up -d --wait worker');
    const done = await c.waitTerminal(ex.id);
    const slow = await c.node(ex.id, 'slow');
    assert(done.status === 'SUCCEEDED', `expected SUCCEEDED, got ${done.status}`);
    assert(slow.attempts.length >= 2, `expected a retried attempt, got ${slow.attempts.length}`);
    assert(
      slow.attempts[0].status === 'ABANDONED',
      `first attempt should be ABANDONED, got ${slow.attempts[0].status}`,
    );
    return { attempts: slow.attempts.map((a) => a.status) };
  },

  async 'worker-crash-after-commit-before-ack'(c) {
    await setWorkerFault('worker.crash_after_commit_before_ack');
    try {
      const wf = await c.publish('crash after commit', chain(logNode()));
      const ex = await c.run(wf.id);
      const done = await c.waitTerminal(ex.id);
      const events = await c.events(ex.id);
      const logRow = await c.node(ex.id, 'log');
      assert(done.status === 'SUCCEEDED', `expected SUCCEEDED, got ${done.status}`);
      assert(
        logRow.attempts.length === 1,
        `redelivered message must not re-execute (attempts=${logRow.attempts.length})`,
      );
      assert(eventCount(events, 'node.succeeded', 'log') === 1, 'exactly one node.succeeded event');
      const restarts = Number(
        exec('docker', [
          'inspect',
          '--format',
          '{{.RestartCount}}',
          dc('ps -q worker').split('\n')[0],
        ]),
      );
      return { workerRestarts: restarts, attempts: logRow.attempts.length };
    } finally {
      await setWorkerFault('');
    }
  },

  async 'orchestrator-stopped-mid-execution'(c) {
    const wf = await c.publish(
      'orchestrator down',
      chain(httpGet('slow', `${FIX_INTERNAL}/slow?ms=3000`), logNode()),
    );
    const ex = await c.run(wf.id);
    await c.waitNodeState(ex.id, 'slow', ['RUNNING']);
    log('stopping orchestrator');
    dc('stop orchestrator');
    await c.waitNodeState(ex.id, 'slow', ['SUCCEEDED']);
    await sleep(4000);
    const during = await c.execution(ex.id);
    assert(
      during.status === 'RUNNING',
      `without an orchestrator the execution cannot advance (status ${during.status})`,
    );
    dc('up -d --wait orchestrator');
    const done = await c.waitTerminal(ex.id);
    assert(done.status === 'SUCCEEDED', `expected SUCCEEDED, got ${done.status}`);
    return { statusWhileDown: during.status };
  },

  async 'relay-crash-after-publish'(c) {
    await setOrchestratorFault('relay.crash_after_publish_before_mark');
    try {
      const wf = await c.publish('relay crash', chain(logNode()));
      const ex = await c.run(wf.id);
      const done = await c.waitTerminal(ex.id);
      const events = await c.events(ex.id);
      assert(done.status === 'SUCCEEDED', `expected SUCCEEDED, got ${done.status}`);
      assert(
        eventCount(events, 'execution.started') === 1,
        'duplicate publication must not start twice',
      );
      assert(eventCount(events, 'node.succeeded', 'log') === 1, 'exactly one node.succeeded');
      return { events: events.length };
    } finally {
      await setOrchestratorFault('');
    }
  },

  async 'redis-outage'(c) {
    const wf = await c.publish(
      'redis outage',
      chain(httpGet('slow', `${FIX_INTERNAL}/slow?ms=2000`), logNode()),
    );
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await c.run(wf.id)).id);
    log('stopping redis for 10s');
    dc('stop redis');
    await sleep(10_000);
    dc('start redis');
    const results = await Promise.all(ids.map((id) => c.waitTerminal(id, 120_000)));
    const statuses = results.map((r) => r.status);
    assert(
      statuses.every((s) => s === 'SUCCEEDED'),
      `all should succeed after Redis returns: ${statuses}`,
    );
    return { statuses };
  },

  async 'redis-message-loss'(c) {
    const wf = await c.publish('redis loss', chain(logNode()));
    dc('stop worker');
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await c.run(wf.id)).id);
    await waitFor(
      'nodes dispatched to ff:tasks',
      async () => Number(redis('XLEN', 'ff:tasks')) > 0,
      30_000,
    );
    log(`deleting ff:tasks stream (XLEN=${redis('XLEN', 'ff:tasks')}) while work is pending`);
    redis('DEL', 'ff:tasks');
    dc('up -d --wait worker');
    const results = await Promise.all(ids.map((id) => c.waitTerminal(id, 120_000)));
    const statuses = results.map((r) => r.status);
    assert(
      statuses.every((s) => s === 'SUCCEEDED'),
      `reconciler must recover lost messages: ${statuses}`,
    );
    const recovered = Number(
      sql(
        `SELECT count(*) FROM execution_events WHERE type = 'recovery.redispatched' AND execution_id = ANY(ARRAY['${ids.join("','")}']::uuid[])`,
      ),
    );
    assert(recovered > 0, 'recovery must be recorded as recovery.redispatched events');
    return { statuses, recoveryEvents: recovered };
  },

  async 'postgres-outage'(c) {
    const wf = await c.publish(
      'postgres outage',
      chain(httpGet('slow', `${FIX_INTERNAL}/slow?ms=3000`), logNode()),
    );
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await c.run(wf.id)).id);
    await c.waitNodeState(ids[0], 'slow', ['RUNNING']);
    log('stopping postgres for 8s');
    dc('stop postgres');
    await sleep(8000);
    dc('start postgres');
    dc('up -d --wait');
    const results = await Promise.all(ids.map((id) => c.waitTerminal(id, 180_000)));
    const statuses = results.map((r) => r.status);
    assert(
      statuses.every((s) => s === 'SUCCEEDED'),
      `all should succeed after PostgreSQL returns: ${statuses}`,
    );
    return { statuses };
  },

  async 'duplicate-messages'(c) {
    const wf = await c.publish('duplicates', chain(logNode()));
    dc('stop worker');
    const ex = await c.run(wf.id);
    const entry = await waitFor(
      'dispatch message',
      async () => {
        const out = redis('--raw', 'XREVRANGE', 'ff:tasks', '+', '-', 'COUNT', '50');
        const line = out.split('\n').find((l) => l.includes(ex.id) && l.includes('node.dispatch'));
        return line ?? null;
      },
      30_000,
    );
    for (let i = 0; i < 5; i++) redis('XADD', 'ff:tasks', '*', 'm', entry);
    log('injected 5 duplicate dispatch messages');
    dc('up -d --wait worker');
    const done = await c.waitTerminal(ex.id);
    const events = await c.events(ex.id);
    const logRow = await c.node(ex.id, 'log');
    assert(done.status === 'SUCCEEDED', `expected SUCCEEDED, got ${done.status}`);
    assert(
      logRow.attempts.length === 1,
      `duplicates must not execute again (attempts=${logRow.attempts.length})`,
    );
    assert(eventCount(events, 'node.succeeded', 'log') === 1, 'one node.succeeded event');
    return { attempts: logRow.attempts.length };
  },

  async 'stale-worker-fenced'(c) {
    await setWorkerFault('worker.stall_before_complete=12s');
    try {
      const wf = await c.publish(
        'stale worker',
        chain(httpGet('fetch', `${FIX_INTERNAL}/a`), logNode()),
      );
      const ex = await c.run(wf.id);
      const done = await c.waitTerminal(ex.id, 120_000);
      const fetchRow = await c.node(ex.id, 'fetch');
      assert(done.status === 'SUCCEEDED', `expected SUCCEEDED, got ${done.status}`);
      assert(fetchRow.attempts.length >= 2, 'lease expiry should have produced a second attempt');
      assert(
        fetchRow.attempts[0].status === 'ABANDONED',
        `stalled attempt must be ABANDONED (got ${fetchRow.attempts[0].status})`,
      );
      await sleep(13_000); // let the stalled attempt try (and fail) to write its stale result
      const after = await c.node(ex.id, 'fetch');
      assert(
        JSON.stringify(after.output) === JSON.stringify(fetchRow.output) &&
          after.finishedAt === fetchRow.finishedAt,
        'stale worker must not overwrite the result',
      );
      const logs = dc('logs --since 2m worker');
      const discarded = /stale[_ ]result[_ ]discarded/i.test(logs);
      assert(discarded, 'worker should log the discarded stale result');
      return { attempts: after.attempts.map((a) => a.status) };
    } finally {
      await setWorkerFault('');
    }
  },

  async 'restart-during-delay'(c) {
    const wf = await c.publish(
      'durable delay',
      chain(n('wait', 'delay', { durationMs: 8000 }), logNode()),
    );
    const ex = await c.run(wf.id);
    const waiting = await c.waitNodeState(ex.id, 'wait', ['WAITING']);
    log('restarting orchestrator and worker during the delay');
    dc('restart orchestrator worker');
    const done = await c.waitTerminal(ex.id);
    const wait = await c.node(ex.id, 'wait');
    assert(done.status === 'SUCCEEDED', `expected SUCCEEDED, got ${done.status}`);
    const slept =
      Date.parse(wait.finishedAt) -
      Date.parse(waiting.readyAt ?? waiting.startedAt ?? done.startedAt);
    assert(slept >= 7900, `delay must not end early (${slept} ms)`);
    return { delayObservedMs: slept };
  },

  async 'restart-during-retry-wait'(c) {
    const key = randomUUID();
    const wf = await c.publish(
      'durable retry',
      chain(
        httpGet('flaky', `${FIX_INTERNAL}/flaky?key=${key}&failures=1`, {
          retryPolicy: { maxAttempts: 3, initialDelayMs: 6000, maxDelayMs: 6000, jitter: 'none' },
        }),
        logNode(),
      ),
    );
    const ex = await c.run(wf.id);
    await c.waitNodeState(ex.id, 'flaky', ['RETRY_WAIT']);
    log('restarting orchestrator and worker while retry is pending');
    dc('restart orchestrator worker');
    const done = await c.waitTerminal(ex.id);
    const flaky = await c.node(ex.id, 'flaky');
    assert(done.status === 'SUCCEEDED', `expected SUCCEEDED, got ${done.status}`);
    assert(
      flaky.attempts.length === 2,
      `expected exactly 2 attempts, got ${flaky.attempts.length}`,
    );
    return { attempts: flaky.attempts.map((a) => `${a.status}:${a.errorClass ?? '-'}`) };
  },

  async 'ambiguous-side-effect'(c) {
    const key = randomUUID();
    const wf = await c.publish(
      'ambiguous post',
      chain(
        n(
          'charge',
          'http_request',
          {
            method: 'POST',
            url: `${FIX_INTERNAL}/sequence?key=${key}&ms=15000`,
            body: { amount: 10 },
          },
          { timeoutMs: 60_000, retryPolicy: { maxAttempts: 3 } },
        ),
        logNode(),
      ),
    );
    const ex = await c.run(wf.id);
    await c.waitNodeState(ex.id, 'charge', ['RUNNING']);
    await waitFor(
      'side effect received by fixture',
      async () => (await (await fetch(`${FIXTURES}/sequence/count?key=${key}`)).json()).count === 1,
      15_000,
      200,
    );
    log('external side effect happened; SIGKILL worker before it can record the outcome');
    dc('kill -s SIGKILL worker');
    dc('up -d --wait worker');
    const done = await c.waitTerminal(ex.id);
    const charge = await c.node(ex.id, 'charge');
    const count = (await (await fetch(`${FIXTURES}/sequence/count?key=${key}`)).json()).count;
    assert(
      charge.state === 'OUTCOME_UNKNOWN',
      `non-idempotent ambiguous outcome must be OUTCOME_UNKNOWN, got ${charge.state}`,
    );
    assert(done.status === 'FAILED', `execution must fail, got ${done.status}`);
    assert(
      count === 1,
      `non-idempotent request must not be repeated automatically (count=${count})`,
    );
    return { nodeState: charge.state, externalCalls: count };
  },

  async 'scheduler-dedupe-with-restarts'(c) {
    const wf = await c.publish('every minute', {
      schemaVersion: 1,
      nodes: [
        n('trigger', 'schedule_trigger', {
          cron: '* * * * *',
          timezone: 'UTC',
          missedRunPolicy: 'skip',
        }),
        logNode(),
      ],
      edges: [e('e1', 'trigger', 'log')],
    });
    log('running two orchestrator replicas (two schedulers) for ~2.5 minutes with a restart');
    dc('up -d --wait --scale orchestrator=2 orchestrator');
    await sleep(75_000);
    dc('restart orchestrator');
    await sleep(75_000);
    dc('up -d --wait --scale orchestrator=1 orchestrator');
    const rows = sql(
      `SELECT scheduled_for, count(*) FROM executions WHERE workflow_id = '${wf.id}' GROUP BY scheduled_for ORDER BY 1`,
    )
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split('|'));
    assert(rows.length >= 2, `expected at least 2 occurrences, got ${rows.length}`);
    assert(
      rows.every(([, count]) => count === '1'),
      `duplicate executions for an occurrence: ${JSON.stringify(rows)}`,
    );
    await c.req('PATCH', c.ws(`/workflows/${wf.id}`), { status: 'archived' }).catch(() => {});
    const schedules = (await c.req('GET', c.ws('/schedules'))).items.filter(
      (s) => s.workflowId === wf.id,
    );
    for (const s of schedules) await c.req('PATCH', c.ws(`/schedules/${s.id}`), { enabled: false });
    return { occurrences: rows.length };
  },
};

// ---- Runner ----------------------------------------------------------------------------------
const selected = process.argv.slice(2);
const names = selected.length ? selected : Object.keys(scenarios);
const results = [];
const client = new Client();
await client.register();

for (const name of names) {
  const fn = scenarios[name];
  if (!fn) {
    console.error(`unknown scenario: ${name}`);
    process.exit(2);
  }
  log(`▶ ${name}`);
  const started = Date.now();
  try {
    const details = await fn(client);
    results.push({ name, passed: true, durationMs: Date.now() - started, details });
    log(`✔ ${name}`, JSON.stringify(details));
  } catch (err) {
    results.push({ name, passed: false, durationMs: Date.now() - started, error: err.message });
    log(`✘ ${name}: ${err.message}`);
    try {
      dc('up -d --wait');
    } catch {
      /* best effort: restore the stack for the next scenario */
    }
  }
}

mkdirSync('tests/resilience/results', { recursive: true });
const report = { finishedAt: new Date().toISOString(), baseUrl: BASE, results };
writeFileSync('tests/resilience/results/latest.json', JSON.stringify(report, null, 2) + '\n');
const failed = results.filter((r) => !r.passed);
console.log(`\n${results.length - failed.length}/${results.length} scenarios passed`);
process.exit(failed.length ? 1 : 0);
