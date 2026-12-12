import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { Api, edge, node, registerViaUi } from '../support/helpers';

const logFlow = (message: string) => ({
  schemaVersion: 1,
  nodes: [node('trigger', 'manual_trigger', {}), node('note', 'log', { message })],
  edges: [edge('e1', 'trigger', 'note')],
});

async function setup(page: Page, baseURL: string) {
  const { workspaceId } = await registerViaUi(page, 'Versions User');
  const api = new Api(page.request, baseURL);
  api.csrf = (await (await page.request.get('/api/v1/auth/me')).json()).csrfToken;
  api.workspaceId = workspaceId;
  return { api, workspaceId };
}

test('export a workflow to JSON and import it as a new workflow', async ({ page, baseURL }) => {
  const { api, workspaceId } = await setup(page, baseURL!);
  await api.createPublished('Exportable', logFlow('hello from export'));
  await page.goto(`/w/${workspaceId}/workflows`);
  await page.getByRole('button', { name: 'Actions for Exportable' }).click();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('menuitem', { name: /Export JSON/ }).click();
  const download = await downloadPromise;
  const path = await download.path();
  const doc = JSON.parse(await readFile(path!, 'utf8'));
  expect(doc).toMatchObject({ format: 'flowforge.workflow', exportVersion: 1, name: 'Exportable' });

  await page.getByRole('button', { name: 'Import' }).click();
  const dialog = page.getByRole('dialog', { name: 'Import workflow' });
  await dialog.getByLabel('Export file (.json)').setInputFiles(path!);
  await dialog.getByRole('button', { name: 'Import' }).click();
  await expect(page).toHaveURL(/\/workflows\/[0-9a-f-]{36}/);
  const list = (await api.get(`/workspaces/${workspaceId}/workflows`)).body.items as Array<{
    name: string;
    latestVersion: number | null;
  }>;
  expect(list).toHaveLength(2);
  const imported = list.find((w) => w.latestVersion === null)!;
  expect(imported.name).toContain('Exportable');
});

test('restore an earlier version into the draft; published versions never change', async ({
  page,
  baseURL,
}) => {
  const { api, workspaceId } = await setup(page, baseURL!);
  const wf = await api.createPublished('Versioned', logFlow('version one'));
  const current = (await api.get(`/workspaces/${workspaceId}/workflows/${wf.id}`)).body;
  const saved = await api.request.put(
    `/api/v1/workspaces/${workspaceId}/workflows/${wf.id}/draft`,
    {
      data: {
        revision: current.draft.revision,
        definition: logFlow('version two'),
        presentation: current.draft.presentation,
      },
      headers: { 'x-csrf-token': api.csrf, origin: baseURL! },
    },
  );
  expect(saved.status()).toBe(200);
  const pub2 = await api.post(`/workspaces/${workspaceId}/workflows/${wf.id}/publish`, {
    revision: (await saved.json()).revision,
  });
  expect(pub2.status).toBe(201);

  await page.goto(`/w/${workspaceId}/workflows/${wf.id}`);
  await page.getByRole('button', { name: 'Version history' }).click();
  await page.getByRole('button', { name: /^v1/ }).click();
  await page.getByRole('button', { name: 'Restore into draft' }).click();
  await page
    .getByRole('alertdialog', { name: 'Restore version 1?' })
    .or(page.getByRole('dialog', { name: 'Restore version 1?' }))
    .getByRole('button', { name: 'Restore' })
    .click();

  await expect
    .poll(async () =>
      JSON.stringify(
        (await api.get(`/workspaces/${workspaceId}/workflows/${wf.id}`)).body.draft.definition,
      ),
    )
    .toContain('version one');
  const v1 = (await api.get(`/workspaces/${workspaceId}/workflows/${wf.id}/versions/1`)).body;
  const v2 = (await api.get(`/workspaces/${workspaceId}/workflows/${wf.id}/versions/2`)).body;
  expect(JSON.stringify(v1.definition)).toContain('version one');
  expect(JSON.stringify(v2.definition)).toContain('version two');
});
