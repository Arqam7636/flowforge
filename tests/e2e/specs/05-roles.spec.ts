import { expect, test } from '@playwright/test';
import { Api, loginViaUi, registerViaUi } from '../support/helpers';

/** Seeded accounts (make seed): viewer@flowforge.local is a viewer of the "Acme Demo" workspace. */
const SEED_PASSWORD = 'flowforge-dev-password';

test('a viewer can inspect but cannot mutate or execute — enforced by the server', async ({
  page,
  baseURL,
}) => {
  await loginViaUi(page, 'viewer@flowforge.local', SEED_PASSWORD);
  const me = await (await page.request.get('/api/v1/auth/me')).json();
  const ws = me.workspaces.find((w: { slug: string }) => w.slug === 'acme-demo');
  expect(ws.role).toBe('viewer');

  await page.goto(`/w/${ws.id}/workflows`);
  await expect(page.getByRole('heading', { name: 'Workflows', level: 1 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create workflow' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Credentials' })).toHaveCount(0);

  // Hidden buttons are not the security boundary: the API rejects the same actions.
  const api = new Api(page.request, baseURL!);
  api.csrf = me.csrfToken;
  api.workspaceId = ws.id;
  const wf = (await api.get(`/workspaces/${ws.id}/workflows`)).body.items[0];
  expect((await api.post(`/workspaces/${ws.id}/workflows`, { name: 'nope' })).status).toBe(403);
  expect(
    (
      await api.post(
        `/workspaces/${ws.id}/workflows/${wf.id}/executions`,
        { input: {} },
        { 'idempotency-key': `v-${Date.now()}` },
      )
    ).status,
  ).toBe(403);
  expect((await api.get(`/workspaces/${ws.id}/credentials`)).status).toBe(403);
});

test('another workspace is invisible (404), even with a guessed id', async ({ page, baseURL }) => {
  await loginViaUi(page, 'developer@flowforge.local', SEED_PASSWORD);
  const victim = await (await page.request.get('/api/v1/auth/me')).json();
  const ws = victim.workspaces.find((w: { slug: string }) => w.slug === 'acme-demo');
  const wfId = (await (await page.request.get(`/api/v1/workspaces/${ws.id}/workflows`)).json())
    .items[0].id;
  await page.context().clearCookies();

  const { workspaceId: own } = await registerViaUi(page, 'Outsider');
  const api = new Api(page.request, baseURL!);
  api.csrf = (await (await page.request.get('/api/v1/auth/me')).json()).csrfToken;
  expect((await api.get(`/workspaces/${ws.id}/workflows`)).status).toBe(404);
  expect((await api.get(`/workspaces/${ws.id}/workflows/${wfId}`)).status).toBe(404);
  expect((await api.get(`/workspaces/${own}/workflows/${wfId}`)).status).toBe(404);
  // The UI does not reveal the foreign workspace: it falls back to the user's own workspace.
  await page.goto(`/w/${ws.id}/workflows`);
  await expect(page).toHaveURL(new RegExp(`/w/${own}`));
  await expect(page.getByText('Acme Demo')).toHaveCount(0);
});
