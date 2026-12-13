#!/usr/bin/env node
// Backup/restore drill against the DEVELOPMENT compose stack (destructive for local data only).
//
//   node scripts/backup-restore-drill.mjs
//
// 1. Creates marker data through the API (user, workflow, published version, finished execution).
// 2. Takes a backup with scripts/backup.sh.
// 3. Destroys the marker workspace (simulated data loss) and verifies it is gone.
// 4. Restores with scripts/restore.sh.
// 5. Verifies the marker data is back, the user can sign in, and a new execution succeeds.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:8080';
// Commands run without a shell (argument arrays), so paths and values can never be interpreted
// as shell syntax.
const run = (file, args, env = {}) =>
  execFileSync(file, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, ...env },
  }).trim();
// SQL is passed as one argv element (psql -c), never through a shell; callers only interpolate
// values validated by requireUuid().
const sql = (q) =>
  run('docker', [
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
    '-c',
    q,
  ]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function requireUuid(value) {
  if (!UUID.test(value)) throw new Error(`unexpected id: ${value}`);
  return value;
}
const log = (m) => console.log(`[drill] ${m}`);

class Client {
  cookie = '';
  csrf = '';
  async req(method, path, body, headers = {}) {
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method,
      headers: {
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(this.cookie ? { cookie: this.cookie } : {}),
        ...(method !== 'GET' ? { 'x-csrf-token': this.csrf, origin: BASE } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie()) this.cookie = c.split(';')[0];
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  }
}

async function waitTerminal(c, ws, id) {
  for (let i = 0; i < 120; i++) {
    const e = await c.req('GET', `/workspaces/${ws}/executions/${id}`);
    if (e.finishedAt) return e;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`execution ${id} did not finish`);
}

const email = `drill-${randomUUID().slice(0, 8)}@example.com`;
const password = 'drill-password-12345';
const c = new Client();
const me = await c.req('POST', '/auth/register', { email, password, displayName: 'Backup Drill' });
c.csrf = me.csrfToken;
const ws = me.workspaces[0].id;
const wf = await c.req('POST', `/workspaces/${ws}/workflows`, {
  name: 'Drill marker',
  definition: {
    schemaVersion: 1,
    nodes: [
      { id: 'trigger', type: 'manual_trigger', typeVersion: 1, config: {} },
      {
        id: 'note',
        type: 'log',
        typeVersion: 1,
        config: { message: 'drill {{ $trigger.body.n }}' },
      },
    ],
    edges: [
      { id: 'e1', source: 'trigger', target: 'note', sourceHandle: 'out', targetHandle: 'in' },
    ],
  },
});
await c.req('POST', `/workspaces/${ws}/workflows/${wf.id}/publish`, {
  revision: wf.draft.revision,
});
const ex = await c.req(
  'POST',
  `/workspaces/${ws}/workflows/${wf.id}/executions`,
  { input: { n: 1 } },
  { 'idempotency-key': randomUUID() },
);
const before = await waitTerminal(c, ws, ex.id);
log(`marker created: workspace ${ws}, execution ${ex.id} ${before.status}`);

// Backups go to a gitignored directory inside the repository (not $TMPDIR) and are removed after
// the drill, so no environment-derived path reaches a child process.
mkdirSync('.drill-backups', { recursive: true });
const dir = mkdtempSync(join('.drill-backups', 'run-'));
run('./scripts/backup.sh', ['compose.yaml', dir]);
const dump = join(
  dir,
  readdirSync(dir).find((f) => f.endsWith('.dump')),
);
log(`backup written: ${dump}`);

sql(`DELETE FROM workspaces WHERE id = '${requireUuid(ws)}'`);
const gone = sql(`SELECT count(*) FROM workflows WHERE workspace_id = '${requireUuid(ws)}'`);
if (gone !== '0') throw new Error('simulated data loss failed');
log('marker workspace deleted (simulated data loss)');

run('./scripts/restore.sh', [dump, 'compose.yaml'], { FLOWFORGE_RESTORE_CONFIRM: 'yes' });
log('restore finished');
// Wait until the proxy and API serve requests again.
for (let i = 0; i < 60; i++) {
  try {
    if ((await fetch(`${BASE}/api/v1/auth/me`)).status === 401) break;
  } catch {
    /* not listening yet */
  }
  await new Promise((r) => setTimeout(r, 1000));
}

const c2 = new Client();
const me2 = await c2.req('POST', '/auth/login', { email, password });
c2.csrf = me2.csrfToken;
const restoredWf = await c2.req('GET', `/workspaces/${ws}/workflows/${wf.id}`);
const restoredEx = await c2.req('GET', `/workspaces/${ws}/executions/${ex.id}`);
if (restoredWf.latestVersion !== 1 || restoredEx.status !== before.status)
  throw new Error('restored data does not match');
const ex2 = await c2.req(
  'POST',
  `/workspaces/${ws}/workflows/${wf.id}/executions`,
  { input: { n: 2 } },
  { 'idempotency-key': randomUUID() },
);
const after = await waitTerminal(c2, ws, ex2.id);
if (after.status !== 'SUCCEEDED') throw new Error(`post-restore execution ${after.status}`);
log(
  `verified: login OK, workflow v${restoredWf.latestVersion} and execution ${restoredEx.status} restored, new execution ${after.status}`,
);
rmSync(dir, { recursive: true, force: true });
console.log('backup-restore drill: PASSED');
