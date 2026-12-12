import { expect, test } from '@playwright/test';
import { Api, edge, FIXTURES, node, registerViaUi } from '../support/helpers';

test('create a credential, use it in a workflow, and never see the secret again', async ({
  page,
  baseURL,
}) => {
  const secret = `e2e-secret-${Date.now()}-do-not-leak`;
  const { workspaceId } = await registerViaUi(page, 'Credential Owner');
  await page.goto(`/w/${workspaceId}/credentials`);
  await page
    .getByRole('button', { name: /new credential|add credential|create credential/i })
    .first()
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Echo bearer');
  await dialog.getByLabel('Type').selectOption('http_bearer');
  await dialog.getByLabel('Token').fill(secret);
  await dialog
    .getByRole('button', { name: /save|create/i })
    .last()
    .click();
  await expect(page.getByRole('row').filter({ hasText: 'Echo bearer' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('row').filter({ hasText: 'Echo bearer' })).toBeVisible();
  expect(await page.content()).not.toContain(secret);

  const api = new Api(page.request, baseURL!);
  api.csrf = (await (await page.request.get('/api/v1/auth/me')).json()).csrfToken;
  api.workspaceId = workspaceId;
  const creds = (await api.get(`/workspaces/${workspaceId}/credentials`)).body;
  expect(JSON.stringify(creds)).not.toContain(secret);
  const credentialId = creds.items.find((c: { name: string }) => c.name === 'Echo bearer').id;

  const wf = await api.createPublished('Authenticated call', {
    schemaVersion: 1,
    nodes: [
      node('trigger', 'manual_trigger', {}),
      node('call', 'http_request', { method: 'GET', url: `${FIXTURES}/echo`, credentialId }),
    ],
    edges: [edge('e1', 'trigger', 'call')],
  });
  const ex = await api.run(wf.id);
  const done = await api.waitTerminal(ex.id);
  expect(done.status).toBe('SUCCEEDED');
  const nodes = await api.get(`/workspaces/${workspaceId}/executions/${ex.id}/nodes`);
  const events = await api.get(`/workspaces/${workspaceId}/executions/${ex.id}/events`);
  // The fixture confirms an Authorization header arrived without echoing its value.
  expect(JSON.stringify(nodes.body)).toContain('Bearer [present]');
  for (const body of [nodes.body, events.body]) expect(JSON.stringify(body)).not.toContain(secret);

  await page.goto(`/w/${workspaceId}/executions/${ex.id}`);
  await expect(page.getByText('Execution status: Succeeded')).toBeVisible();
  expect(await page.content()).not.toContain(secret);
});
