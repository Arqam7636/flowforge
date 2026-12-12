import { expect, test } from '@playwright/test';
import {
  addNode,
  connect,
  createWorkflowViaUi,
  expectNoValidationIssues,
  fillField,
  publish,
  registerViaUi,
  runFromEditor,
} from '../support/helpers';

/**
 * Master journey (all through the UI): register → workspace → build a workflow visually →
 * configure and connect nodes → validate → publish → run → observe → inspect output →
 * execution history → re-run.
 */
test('build, publish, run, inspect and re-run a workflow', async ({ page }) => {
  const { workspaceId } = await registerViaUi(page, 'Journey User');
  await expect(page.getByRole('heading', { name: 'Overview', level: 1 })).toBeVisible();
  await createWorkflowViaUi(page, workspaceId, 'Customer lookup');

  await addNode(page, 'HTTP Request', 'fetch_customer');
  await fillField(page, 'URL', 'http://fixtures:8085/customers/{{ $trigger.body.customerId }}');
  await addNode(page, 'Log', 'announce');
  await fillField(page, 'Message', 'Customer email: {{ $nodes.fetch_customer.output.body.email }}');
  await expect(page.getByRole('tab', { name: /Validation \(\d+\)/ })).toBeVisible(); // unconnected → issues

  await connect(page, 'trigger', 'fetch_customer');
  await connect(page, 'fetch_customer', 'announce');
  await expectNoValidationIssues(page);

  await publish(page);
  await expect(page.getByRole('dialog', { name: /Published version 1/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText(/v1 · published/)).toBeVisible();

  const executionId = await runFromEditor(page, { customerId: 42 });
  await expect(page.getByRole('heading', { name: 'Customer lookup v1', level: 1 })).toBeVisible();
  await expect(page.getByText('Execution status: Succeeded')).toBeVisible({ timeout: 30_000 });
  const graph = page.getByRole('application', { name: 'Execution graph' });
  for (const id of ['trigger', 'fetch_customer', 'announce']) {
    await expect(graph.getByTestId(`node-${id}`)).toContainText('Succeeded');
  }
  await expect(page.getByRole('list', { name: 'Execution timeline' })).toContainText(
    'Customer email: customer42@example.test',
  );

  // Inspect a node's sanitized output.
  await page
    .getByRole('row', { name: /^fetch_customer/ })
    .getByRole('button', { name: 'fetch_customer' })
    .click();
  await expect(page.getByRole('dialog').filter({ hasText: 'fetch_customer' })).toContainText(
    'customer42@example.test',
  );
  await page.keyboard.press('Escape');

  // Execution history shows the run.
  await page.getByRole('link', { name: 'Executions' }).first().click();
  await expect(page.getByRole('row').filter({ hasText: 'Customer lookup' }).first()).toContainText(
    'Succeeded',
  );

  // Re-run creates a new execution that references the original.
  await page.goto(`/w/${workspaceId}/executions/${executionId}`);
  await page.getByRole('button', { name: 'Re-run' }).click();
  await page
    .getByRole('alertdialog', { name: 'Re-run this execution?' })
    .or(page.getByRole('dialog', { name: 'Re-run this execution?' }))
    .getByRole('button', { name: /re-run/i })
    .click();
  await page.waitForURL(
    (url) => url.pathname.includes('/executions/') && !url.pathname.endsWith(executionId),
  );
  await expect(page.getByText(/Re-run of/)).toBeVisible();
  await expect(page.getByText('Execution status: Succeeded')).toBeVisible({ timeout: 30_000 });
});
