// k6 load scenarios. Select with SCENARIO=<name> (see docs/testing/performance.md):
//   list        workflow listing (read path)
//   create      execution creation throughput/latency (target: 25/s for 5 min, p95 < 300 ms)
//   webhook     signed webhook ingestion
//   branching   conditional workflows
//   parallel    parallel fan-out workflows (fixture HTTP calls)
//   scaling     worker-bound parallel workflows (3 × 200 ms calls) for 1/2/4-worker comparisons
//   sustained   mixed sustained workload
// Results are summarised into tests/load/results/<scenario>-<timestamp>.json by run.sh.
import http from 'k6/http';
import { check, sleep } from 'k6';
import {
  API,
  WORKFLOWS,
  createAndPublish,
  json,
  registerSession,
  runWorkflow,
  signWebhook,
} from './lib.js';

const SCENARIO = __ENV.SCENARIO || 'create';
const RATE = Number(__ENV.RATE || 25);
const DURATION = __ENV.DURATION || '5m';

const arrival = (rate) => ({
  executor: 'constant-arrival-rate',
  rate,
  timeUnit: '1s',
  duration: DURATION,
  preAllocatedVUs: Math.max(10, rate * 2),
  maxVUs: Math.max(50, rate * 6),
});

export const options = {
  scenarios: {
    [SCENARIO]:
      SCENARIO === 'list'
        ? { executor: 'constant-vus', vus: Number(__ENV.VUS || 20), duration: DURATION }
        : arrival(RATE),
  },
  thresholds: {
    'http_req_failed{expected_response:true}': ['rate<0.01'],
    'http_req_duration{name:create_execution}': ['p(95)<300'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  // Executions are capped per workspace (max_concurrent_executions); the load user owns its own
  // workspace so limits apply exactly as they would for a real tenant.
  const s = registerSession(SCENARIO);
  // Raise the per-workspace running-execution limit so the test measures engine throughput rather
  // than the (intentional) default tenant quota of 20 concurrent executions.
  http.patch(
    `${API}/workspaces/${s.workspaceId}`,
    JSON.stringify({ maxConcurrentExecutions: Number(__ENV.WORKSPACE_LIMIT || 500) }),
    { headers: s.headers },
  );
  const wf = {};
  for (const [name, def] of Object.entries(WORKFLOWS))
    wf[name] = createAndPublish(s, `load ${name}`, def);
  return { s, wf };
}

export default function (data) {
  const { s, wf } = data;

  switch (SCENARIO) {
    case 'list': {
      const res = http.get(`${API}/workspaces/${s.workspaceId}/workflows?limit=25`, {
        headers: { Cookie: s.headers.Cookie },
        tags: { name: 'list_workflows' },
      });
      check(res, { 'list 200': (r) => r.status === 200 });
      sleep(0.1);
      break;
    }
    case 'create':
      runWorkflow(s, wf.simple.workflowId, { id: __ITER });
      break;
    case 'branching':
      runWorkflow(s, wf.branching.workflowId, { amount: __ITER % 200 });
      break;
    case 'parallel':
      runWorkflow(s, wf.parallel.workflowId, {});
      break;
    case 'scaling':
      runWorkflow(s, wf.parallel_slow.workflowId, {});
      break;
    case 'webhook': {
      const body = JSON.stringify({ id: `${__VU}-${__ITER}` });
      const hook = wf.webhook.publish.webhook;
      const res = http.post(
        // The published URL uses PUBLIC_BASE_URL; inside the compose network use the API address.
        `${API}/hooks/${hook.id}`,
        body,
        {
          headers: {
            'Content-Type': 'application/json',
            'X-FlowForge-Signature': signWebhook(hook.secret, body),
          },
          tags: { name: 'webhook' },
        },
      );
      check(res, { 'webhook 202': (r) => r.status === 202 });
      break;
    }
    case 'sustained': {
      const pick = __ITER % 10;
      if (pick < 6) runWorkflow(s, wf.simple.workflowId, { id: __ITER });
      else if (pick < 8) runWorkflow(s, wf.branching.workflowId, { amount: __ITER % 200 });
      else runWorkflow(s, wf.parallel.workflowId, {});
      break;
    }
    default:
      throw new Error(`unknown SCENARIO ${SCENARIO}`);
  }
}

export function teardown(data) {
  // Report how many accepted executions reached each status once load drains (checked by run.sh).
  const res = http.get(`${API}/workspaces/${data.s.workspaceId}/stats/overview?range=24h`, {
    headers: { Cookie: data.s.headers.Cookie },
  });
  const stats = json(res);
  if (stats) console.log(`overview after run: ${JSON.stringify(stats.totals)}`);
}
