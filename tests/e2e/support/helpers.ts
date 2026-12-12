import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';

export const PASSWORD = 'e2e-password-12345';
export const uniqueEmail = (tag: string) => `e2e-${tag}-${randomUUID().slice(0, 8)}@example.com`;

/** Registers through the UI and returns the workspace id from the URL. */
export async function registerViaUi(
  page: Page,
  name = 'E2E User',
  email = uniqueEmail('user'),
): Promise<{ workspaceId: string; email: string }> {
  await page.goto('/register');
  await page.getByLabel('Your name').fill(name);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  const repeat = page.getByLabel('Repeat password');
  if (await repeat.count()) await repeat.fill(PASSWORD);
  await page.getByRole('button', { name: /create account/i }).click();
  await page.waitForURL(/\/w\/[0-9a-f-]{36}/);
  return { workspaceId: page.url().match(/\/w\/([0-9a-f-]{36})/)![1]!, email };
}

export async function loginViaUi(page: Page, email: string, password = PASSWORD) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: /sign in/i }).click();
  await page.waitForURL(/\/w\/[0-9a-f-]{36}/);
}

/** Creates a workflow from the workflows page and lands in the editor. */
export async function createWorkflowViaUi(
  page: Page,
  workspaceId: string,
  name: string,
  trigger: 'manual' | 'webhook' | 'schedule' = 'manual',
) {
  await page.goto(`/w/${workspaceId}/workflows`);
  await page.getByRole('button', { name: 'Create workflow' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Create workflow' });
  await dialog.getByLabel('Name').fill(name);
  const label = { manual: /manual/i, webhook: /webhook/i, schedule: /schedule/i }[trigger];
  const option = await dialog
    .getByLabel('Starts when')
    .locator('option')
    .filter({ hasText: label })
    .getAttribute('value');
  await dialog.getByLabel('Starts when').selectOption(option!);
  await dialog.getByRole('button', { name: 'Create and open editor' }).click();
  await page.waitForURL(/\/workflows\/[0-9a-f-]{36}/);
  await expect(page.getByRole('application', { name: 'Workflow canvas' })).toBeVisible();
}

const inspector = (page: Page) => page.getByRole('complementary', { name: 'Inspector' });

/** Adds a node from the palette (it becomes selected) and renames its id. */
export async function addNode(page: Page, paletteLabel: string, nodeId: string) {
  await page
    .getByRole('complementary', { name: 'Node palette' })
    .getByRole('button', { name: new RegExp(`^${paletteLabel}`) })
    .click();
  const id = inspector(page).getByLabel('Node id');
  await id.fill(nodeId);
  await id.press('Tab');
  await expect(page.getByTestId(`node-${nodeId}`)).toBeVisible();
}

export async function selectNode(page: Page, nodeId: string) {
  await page.getByTestId(`node-${nodeId}`).click();
  await expect(inspector(page).getByLabel('Node id')).toHaveValue(nodeId);
}

export async function fillField(page: Page, label: string, value: string) {
  const field = inspector(page).getByLabel(label, { exact: true });
  await field.fill(value);
  await field.press('Tab');
}

/** Waits until the canvas viewport stops moving (fit-to-view animates after a node is added). */
export async function waitForCanvasIdle(page: Page) {
  const viewport = page.locator('.react-flow__viewport').first();
  let previous = '';
  await expect
    .poll(
      async () => {
        const current = (await viewport.getAttribute('style')) ?? '';
        const stable = current === previous;
        previous = current;
        return stable;
      },
      { intervals: [150], timeout: 5_000 },
    )
    .toBe(true);
}

/** Connects two handles by dragging, the way a user does. */
export async function connect(page: Page, source: string, target: string, sourceHandle = 'out') {
  await waitForCanvasIdle(page);
  const from = page.getByLabel(`${source} ${sourceHandle} output`, { exact: true });
  const to = page.getByLabel(`${target} input`, { exact: true });
  await from.hover();
  await page.mouse.down();
  const box = (await to.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 });
  await page.mouse.up();
}

export async function expectNoValidationIssues(page: Page) {
  await expect(page.getByRole('tab', { name: /^Validation$/ })).toBeVisible();
}

export async function publish(page: Page) {
  await page.getByRole('button', { name: 'Publish' }).click();
}

/** Runs the latest published version with JSON input and returns the execution id. */
export async function runFromEditor(page: Page, input: unknown = {}): Promise<string> {
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Run workflow' });
  await dialog.getByLabel('Input (JSON)').fill(JSON.stringify(input));
  await dialog.getByRole('button', { name: /^Run/ }).click();
  await page.waitForURL(/\/executions\/[0-9a-f-]{36}/);
  return page.url().match(/\/executions\/([0-9a-f-]{36})/)![1]!;
}

/** API helper for fast setup (the API is the same one the UI uses). */
export class Api {
  csrf = '';
  workspaceId = '';
  constructor(
    readonly request: APIRequestContext,
    private readonly baseURL: string,
  ) {}

  private headers(extra: Record<string, string> = {}) {
    return { 'x-csrf-token': this.csrf, origin: this.baseURL, ...extra };
  }

  async login(email: string, password = PASSWORD) {
    const res = await this.request.post('/api/v1/auth/login', { data: { email, password } });
    expect(res.status()).toBe(200);
    const me = await res.json();
    this.csrf = me.csrfToken;
    this.workspaceId = me.workspaces[0].id;
    return me;
  }

  async post(path: string, data?: unknown, headers: Record<string, string> = {}) {
    const res = await this.request.post(`/api/v1${path}`, { data, headers: this.headers(headers) });
    return { status: res.status(), body: await res.json().catch(() => null) };
  }

  async get(path: string) {
    const res = await this.request.get(`/api/v1${path}`);
    return { status: res.status(), body: await res.json().catch(() => null) };
  }

  async createPublished(
    name: string,
    definition: unknown,
  ): Promise<{
    id: string;
    publish: { webhook: { id: string; url: string; secret: string } | null };
  }> {
    const created = await this.post(`/workspaces/${this.workspaceId}/workflows`, {
      name,
      definition,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const pub = await this.post(
      `/workspaces/${this.workspaceId}/workflows/${created.body.id}/publish`,
      { revision: created.body.draft.revision },
    );
    expect(pub.status, JSON.stringify(pub.body)).toBe(201);
    return { id: created.body.id, publish: pub.body };
  }

  async run(workflowId: string, input: unknown = {}) {
    const res = await this.post(
      `/workspaces/${this.workspaceId}/workflows/${workflowId}/executions`,
      { input },
      { 'idempotency-key': randomUUID() },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    return res.body as { id: string };
  }

  async waitTerminal(executionId: string, timeoutMs = 60_000) {
    let body: { status: string } | null = null;
    await expect
      .poll(
        async () => {
          body = (await this.get(`/workspaces/${this.workspaceId}/executions/${executionId}`)).body;
          return body?.status;
        },
        { timeout: timeoutMs },
      )
      .toMatch(/SUCCEEDED|FAILED|CANCELLED|TIMED_OUT/);
    return body!;
  }
}

/** Workflow definition builders for API-driven setup. */
export const node = (
  id: string,
  type: string,
  config: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({ id, type, typeVersion: 1, config, ...extra });
export const edge = (id: string, source: string, target: string, sourceHandle = 'out') => ({
  id,
  source,
  target,
  sourceHandle,
  targetHandle: 'in',
});
export const FIXTURES = 'http://fixtures:8085';
