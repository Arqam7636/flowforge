import { expect, test } from '@playwright/test';
import { Api, edge, node, registerViaUi, selectNode } from '../support/helpers';

test('concurrent draft edits produce a conflict instead of silently overwriting', async ({
  page,
  baseURL,
  context,
}) => {
  const { workspaceId } = await registerViaUi(page, 'Conflict User');
  const api = new Api(page.request, baseURL!);
  api.csrf = (await (await page.request.get('/api/v1/auth/me')).json()).csrfToken;
  api.workspaceId = workspaceId;
  const created = await api.post(`/workspaces/${workspaceId}/workflows`, {
    name: 'Shared draft',
    definition: {
      schemaVersion: 1,
      nodes: [node('trigger', 'manual_trigger', {}), node('note', 'log', { message: 'original' })],
      edges: [edge('e1', 'trigger', 'note')],
    },
  });
  const url = `/w/${workspaceId}/workflows/${created.body.id}`;

  const tabA = page;
  const tabB = await context.newPage();
  await tabA.goto(url);
  await tabB.goto(url);

  const editMessage = async (tab: typeof page, text: string) => {
    await selectNode(tab, 'note');
    const message = tab
      .getByRole('complementary', { name: 'Inspector' })
      .getByLabel('Message', { exact: true });
    await message.fill(text);
    await message.press('Tab');
  };

  await editMessage(tabA, 'edited in tab A');
  await expect(tabA.getByRole('status').filter({ hasText: /Saved/ })).toBeVisible({
    timeout: 15_000,
  });
  await expect
    .poll(
      async () =>
        (await api.get(`/workspaces/${workspaceId}/workflows/${created.body.id}`)).body.draft
          .revision,
    )
    .toBe(2);

  await editMessage(tabB, 'edited in tab B');
  const conflict = tabB
    .getByRole('dialog', { name: 'This draft changed elsewhere' })
    .or(tabB.getByRole('alertdialog', { name: 'This draft changed elsewhere' }));
  await expect(conflict).toBeVisible({ timeout: 15_000 });
  // Server still holds tab A's change: nothing was overwritten silently.
  expect(
    JSON.stringify(
      (await api.get(`/workspaces/${workspaceId}/workflows/${created.body.id}`)).body.draft
        .definition,
    ),
  ).toContain('edited in tab A');

  await conflict.getByRole('button', { name: 'Load theirs' }).click();
  await selectNode(tabB, 'note');
  await expect(
    tabB.getByRole('complementary', { name: 'Inspector' }).getByLabel('Message', { exact: true }),
  ).toHaveValue('edited in tab A');
});
