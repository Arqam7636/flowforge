import { expect, test, type Page } from '@playwright/test';
import { loginViaUi } from '../support/helpers';

/**
 * Captures the README screenshots from the running stack (make up && make seed, plus real
 * executions). Run with: pnpm --filter @flowforge/e2e exec playwright test -c screenshots.config.ts
 * Nothing is mocked: every screen shows data persisted by the real API and engine.
 */
const OUT = '../../docs/images';
const THEME_KEY = process.env.THEME_KEY ?? 'flowforge.theme';

async function setTheme(page: Page, theme: 'light' | 'dark') {
  await page.evaluate(([k, t]) => localStorage.setItem(k!, t!), [THEME_KEY, theme]);
}

async function workspaceId(page: Page) {
  const me = await (await page.request.get('/api/v1/auth/me')).json();
  return me.workspaces.find((w: { slug: string }) => w.slug === 'acme-demo').id as string;
}

async function executionOf(page: Page, ws: string, workflowName: string, status: string) {
  const list = await (
    await page.request.get(`/api/v1/workspaces/${ws}/executions?limit=100&status=${status}`)
  ).json();
  return list.items.find((e: { workflowName: string }) => e.workflowName === workflowName)
    .id as string;
}

for (const theme of ['light', 'dark'] as const) {
  test(`screenshots (${theme})`, async ({ page }) => {
    await page.goto('/login');
    await setTheme(page, theme);
    await loginViaUi(page, 'developer@flowforge.local', 'flowforge-dev-password');
    const ws = await workspaceId(page);
    const suffix = theme === 'dark' ? '-dark' : '';

    await page.goto(`/w/${ws}`);
    await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
    await page.waitForTimeout(1200); // chart animation
    await page.screenshot({ path: `${OUT}/overview${suffix}.png` });

    const wfs = await (
      await page.request.get(`/api/v1/workspaces/${ws}/workflows?limit=50`)
    ).json();
    const webhookFlow = wfs.items.find(
      (w: { name: string }) => w.name === 'Customer webhook processing',
    );
    await page.goto(`/w/${ws}/workflows/${webhookFlow.id}`);
    await expect(page.getByRole('application', { name: 'Workflow canvas' })).toBeVisible();
    await page.getByRole('button', { name: 'Fit View' }).click();
    await page.waitForTimeout(800);
    await page.getByTestId('node-is_premium').click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/editor${suffix}.png` });

    if (theme === 'light') {
      await page.goto(`/w/${ws}/workflows`);
      await expect(page.getByRole('heading', { name: 'Workflows' })).toBeVisible();
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${OUT}/workflows.png` });

      await page.goto(`/w/${ws}/executions`);
      await expect(page.getByRole('heading', { name: 'Executions' })).toBeVisible();
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${OUT}/executions.png` });

      const failed = await executionOf(page, ws, 'Inventory sync', 'FAILED');
      await page.goto(`/w/${ws}/executions/${failed}`);
      await expect(page.getByText('Execution status: Failed')).toBeVisible();
      await page
        .getByRole('row', { name: /^fetch_stock/ })
        .getByRole('button', { name: 'fetch_stock' })
        .click();
      await page.waitForTimeout(500);
      await page.screenshot({ path: `${OUT}/execution-failed.png` });
    }

    const ok = await executionOf(page, ws, 'Parallel API aggregation', 'SUCCEEDED');
    await page.goto(`/w/${ws}/executions/${ok}`);
    await expect(page.getByText('Execution status: Succeeded')).toBeVisible();
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${OUT}/execution${suffix}.png` });
  });
}
