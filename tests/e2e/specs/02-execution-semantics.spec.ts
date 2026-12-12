import { expect, test } from '@playwright/test';
import { Api, edge, FIXTURES, node, registerViaUi } from '../support/helpers';

/**
 * Branching, parallelism, failures, retries and cancellation as a user sees them. Workflows are
 * created through the API (the same one the editor uses) to keep these tests focused on execution.
 */
test.describe('execution semantics in the UI', () => {
  let api: Api;
  let workspaceId: string;

  test.beforeEach(async ({ page, baseURL }) => {
    ({ workspaceId } = await registerViaUi(page, 'Semantics User'));
    api = new Api(page.request, baseURL!);
    api.csrf = (await (await page.request.get('/api/v1/auth/me')).json()).csrfToken;
    api.workspaceId = workspaceId;
  });

  const nodeCard = (page: import('@playwright/test').Page, id: string) =>
    page.getByRole('application', { name: 'Execution graph' }).getByTestId(`node-${id}`);

  test('conditional branch skips the unselected path and merge does not deadlock', async ({
    page,
  }) => {
    const wf = await api.createPublished('Branching', {
      schemaVersion: 1,
      nodes: [
        node('trigger', 'manual_trigger', {}),
        node('check', 'condition', {
          condition: { left: '{{ $trigger.body.amount }}', op: 'gt', right: 100 },
        }),
        node('big', 'log', { message: 'big order' }),
        node('small', 'log', { message: 'small order' }),
        node('join', 'merge', {}),
      ],
      edges: [
        edge('e1', 'trigger', 'check'),
        edge('e2', 'check', 'big', 'true'),
        edge('e3', 'check', 'small', 'false'),
        edge('e4', 'big', 'join'),
        edge('e5', 'small', 'join'),
      ],
    });
    const ex = await api.run(wf.id, { amount: 250 });
    await page.goto(`/w/${workspaceId}/executions/${ex.id}`);
    await expect(page.getByText('Execution status: Succeeded')).toBeVisible({ timeout: 30_000 });
    await expect(nodeCard(page, 'big')).toContainText('Succeeded');
    await expect(nodeCard(page, 'small')).toContainText('Skipped');
    await expect(nodeCard(page, 'join')).toContainText('Succeeded');
  });

  test('independent branches run concurrently', async ({ page }) => {
    const wf = await api.createPublished('Parallel', {
      schemaVersion: 1,
      nodes: [
        node('trigger', 'manual_trigger', {}),
        ...['a', 'b', 'c'].map((id) =>
          node(id, 'http_request', { method: 'GET', url: `${FIXTURES}/slow?ms=1500` }),
        ),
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
    });
    const ex = await api.run(wf.id);
    await page.goto(`/w/${workspaceId}/executions/${ex.id}`);
    await expect(page.getByText('Execution status: Succeeded')).toBeVisible({ timeout: 30_000 });
    const nodes = (await api.get(`/workspaces/${workspaceId}/executions/${ex.id}/nodes`)).body
      .items as Array<{ nodeId: string; startedAt: string; finishedAt: string }>;
    const branch = nodes.filter((n) => ['a', 'b', 'c'].includes(n.nodeId));
    const latestStart = Math.max(...branch.map((n) => Date.parse(n.startedAt)));
    const earliestEnd = Math.min(...branch.map((n) => Date.parse(n.finishedAt)));
    expect(latestStart, 'all three 1.5 s branches must overlap in time').toBeLessThan(earliestEnd);
  });

  test('a permanent failure fails the workflow without retrying', async ({ page }) => {
    const wf = await api.createPublished('Permanent failure', {
      schemaVersion: 1,
      nodes: [
        node('trigger', 'manual_trigger', {}),
        node(
          'call',
          'http_request',
          { method: 'GET', url: `${FIXTURES}/status/404` },
          { retryPolicy: { maxAttempts: 3, initialDelayMs: 200 } },
        ),
        node('after', 'log', { message: 'never' }),
      ],
      edges: [edge('e1', 'trigger', 'call'), edge('e2', 'call', 'after')],
    });
    const ex = await api.run(wf.id);
    await page.goto(`/w/${workspaceId}/executions/${ex.id}`);
    await expect(page.getByText('Execution status: Failed')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('row', { name: /^call/ })).toContainText('1/3');
    await expect(nodeCard(page, 'after')).toContainText('Cancelled');
  });

  test('a transient failure is retried with backoff and then succeeds', async ({ page }) => {
    const key = `retry-${Date.now()}`;
    const wf = await api.createPublished('Transient failure', {
      schemaVersion: 1,
      nodes: [
        node('trigger', 'manual_trigger', {}),
        node(
          'flaky',
          'http_request',
          { method: 'GET', url: `${FIXTURES}/flaky?key=${key}&failures=2` },
          { retryPolicy: { maxAttempts: 4, initialDelayMs: 300, maxDelayMs: 1000 } },
        ),
      ],
      edges: [edge('e1', 'trigger', 'flaky')],
    });
    const ex = await api.run(wf.id);
    await page.goto(`/w/${workspaceId}/executions/${ex.id}`);
    await expect(page.getByText('Execution status: Succeeded')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('row', { name: /^flaky/ })).toContainText('3/4');
    await expect(page.getByRole('list', { name: 'Execution timeline' })).toContainText(/retry/i);
  });

  test('cancelling a running execution stops it', async ({ page }) => {
    const wf = await api.createPublished('Long running', {
      schemaVersion: 1,
      nodes: [
        node('trigger', 'manual_trigger', {}),
        node(
          'slow',
          'http_request',
          { method: 'GET', url: `${FIXTURES}/slow?ms=30000` },
          { timeoutMs: 60000 },
        ),
        node('after', 'log', { message: 'never' }),
      ],
      edges: [edge('e1', 'trigger', 'slow'), edge('e2', 'slow', 'after')],
    });
    const ex = await api.run(wf.id);
    await page.goto(`/w/${workspaceId}/executions/${ex.id}`);
    await expect(nodeCard(page, 'slow')).toContainText('Running', { timeout: 20_000 });
    await page.getByRole('button', { name: /^Cancel/ }).click();
    await page
      .getByRole('alertdialog', { name: 'Cancel this execution?' })
      .or(page.getByRole('dialog', { name: 'Cancel this execution?' }))
      .getByRole('button', { name: /cancel execution|confirm|yes/i })
      .click();
    await expect(page.getByText('Execution status: Cancelled')).toBeVisible({ timeout: 30_000 });
    await expect(nodeCard(page, 'after')).toContainText('Cancelled');
  });
});
