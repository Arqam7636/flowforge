import { expect, test, type Page } from '@playwright/test';
import { Api, edge, FIXTURES, node, registerViaUi } from '../support/helpers';

/** Live execution monitoring over SSE, including reconnection and page refresh recovery. */
const slowChain = (ms: number) => ({
  schemaVersion: 1,
  nodes: [
    node('trigger', 'manual_trigger', {}),
    node(
      'first',
      'http_request',
      { method: 'GET', url: `${FIXTURES}/slow?ms=${ms}` },
      { timeoutMs: 60000 },
    ),
    node(
      'second',
      'http_request',
      { method: 'GET', url: `${FIXTURES}/slow?ms=${ms}` },
      { timeoutMs: 60000 },
    ),
    node('done', 'log', { message: 'finished' }),
  ],
  edges: [
    edge('e1', 'trigger', 'first'),
    edge('e2', 'first', 'second'),
    edge('e3', 'second', 'done'),
  ],
});

async function setup(page: Page, baseURL: string) {
  const { workspaceId } = await registerViaUi(page, 'Live User');
  const api = new Api(page.request, baseURL);
  api.csrf = (await (await page.request.get('/api/v1/auth/me')).json()).csrfToken;
  api.workspaceId = workspaceId;
  return { api, workspaceId };
}
const card = (page: Page, id: string) =>
  page.getByRole('application', { name: 'Execution graph' }).getByTestId(`node-${id}`);

test('node states update live without reloading', async ({ page, baseURL }) => {
  const { api, workspaceId } = await setup(page, baseURL!);
  const wf = await api.createPublished('Live chain', slowChain(2500));
  const ex = await api.run(wf.id);
  await page.goto(`/w/${workspaceId}/executions/${ex.id}`);
  let navigations = 0;
  page.on('framenavigated', () => navigations++);
  await expect(card(page, 'first')).toContainText('Running', { timeout: 15_000 });
  await expect(card(page, 'second')).toContainText('Running', { timeout: 15_000 });
  await expect(page.getByText('Execution status: Succeeded')).toBeVisible({ timeout: 30_000 });
  await expect(card(page, 'done')).toContainText('Succeeded');
  expect(navigations, 'updates must arrive over SSE, not by reloading').toBe(0);
});

test('stream reconnects after a network interruption and backfills missed events', async ({
  page,
  baseURL,
  context,
}) => {
  const { api, workspaceId } = await setup(page, baseURL!);
  const wf = await api.createPublished('Reconnect chain', slowChain(2000));
  const ex = await api.run(wf.id);
  await page.goto(`/w/${workspaceId}/executions/${ex.id}`);
  await expect(card(page, 'first')).toContainText('Running', { timeout: 15_000 });
  await context.setOffline(true);
  // While offline the execution keeps progressing on the server.
  await expect
    .poll(
      async () => (await api.get(`/workspaces/${workspaceId}/executions/${ex.id}`)).body.status,
      { timeout: 30_000 },
    )
    .toBe('SUCCEEDED');
  await context.setOffline(false);
  await expect(page.getByText('Execution status: Succeeded')).toBeVisible({ timeout: 30_000 });
  await expect(card(page, 'done')).toContainText('Succeeded');
  const timeline = page.getByRole('list', { name: 'Execution timeline' });
  await expect(timeline).toContainText('Execution succeeded');
  // Every persisted event is shown exactly once (no gaps, no duplicates after reconnect).
  const events = (await api.get(`/workspaces/${workspaceId}/executions/${ex.id}/events?limit=500`))
    .body.items;
  await expect(timeline.getByRole('listitem')).toHaveCount(events.length);
});

test('refreshing mid-run restores state from the server', async ({ page, baseURL }) => {
  const { api, workspaceId } = await setup(page, baseURL!);
  const wf = await api.createPublished('Refresh chain', slowChain(2000));
  const ex = await api.run(wf.id);
  await page.goto(`/w/${workspaceId}/executions/${ex.id}`);
  await expect(card(page, 'first')).toContainText('Running', { timeout: 15_000 });
  await page.reload();
  await expect(page.getByText('Execution status: Succeeded')).toBeVisible({ timeout: 30_000 });
  await expect(card(page, 'first')).toContainText('Succeeded');
});
