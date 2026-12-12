import { WorkflowExport, type Role } from '@flowforge/contracts';
import type { INestApplicationContext } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomToken } from '../common/crypto.js';
import { PasswordsService } from '../auth/passwords.service.js';
import type { AppConfig } from '../config/config.js';
import { DatabaseService } from '../db/database.service.js';
import { users, workflows, workspaceMembers, workspaces } from '../db/schema.js';
import { ExecutionsService } from '../executions/executions.service.js';
import { WorkflowsService } from '../workflows/workflows.service.js';

/** Documented development-only password for the seeded accounts (never used in demo mode). */
export const DEV_PASSWORD = 'flowforge-dev-password';
export const DEV_ACCOUNTS: Array<{ email: string; displayName: string; role: Role }> = [
  { email: 'owner@flowforge.local', displayName: 'Olivia Owner', role: 'owner' },
  { email: 'admin@flowforge.local', displayName: 'Adam Admin', role: 'admin' },
  { email: 'developer@flowforge.local', displayName: 'Dana Developer', role: 'developer' },
  { email: 'viewer@flowforge.local', displayName: 'Victor Viewer', role: 'viewer' },
];
const DEMO_BLOCKED_NODES = new Set(['webhook_trigger', 'email_notification']);

export interface SeedSummary {
  workspaceId: string;
  createdUsers: number;
  importedWorkflows: number;
  publishedWorkflows: number;
  executionsStarted: number;
}

export class SeedRefused extends Error {}

/**
 * Idempotent development/demo seed. Development: "Acme Demo" with one account per role.
 * Demo: a read-only "FlowForge Showcase" owned by a system account nobody can sign in to; guests
 * join it as viewers on registration. Refuses to run unless explicitly enabled.
 */
export async function seed(
  app: INestApplicationContext,
  config: AppConfig,
  examplesDir: string,
  options: { runExamples?: boolean } = {},
): Promise<SeedSummary> {
  if (!['development', 'demo'].includes(config.FLOWFORGE_ENV) || !config.FLOWFORGE_SEED_DEMO) {
    throw new SeedRefused(
      'Seeding requires FLOWFORGE_ENV=development|demo and FLOWFORGE_SEED_DEMO=true.',
    );
  }
  const db = app.get(DatabaseService).db;
  const passwords = app.get(PasswordsService);
  const workflowsService = app.get(WorkflowsService);
  const executions = app.get(ExecutionsService);
  const demo = config.demo;
  const summary: SeedSummary = {
    workspaceId: '',
    createdUsers: 0,
    importedWorkflows: 0,
    publishedWorkflows: 0,
    executionsStarted: 0,
  };

  const accounts = demo
    ? [
        {
          email: 'showcase@flowforge.local',
          displayName: 'FlowForge Showcase',
          role: 'owner' as Role,
        },
      ]
    : DEV_ACCOUNTS;
  // The demo showcase owner gets an unguessable password that is never printed.
  const password = demo ? randomToken(32) : DEV_PASSWORD;

  const userIds = new Map<string, string>();
  for (const acct of accounts) {
    const [existing] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, acct.email));
    if (existing) {
      userIds.set(acct.email, existing.id);
      continue;
    }
    const [created] = await db
      .insert(users)
      .values({
        email: acct.email,
        displayName: acct.displayName,
        passwordHash: await passwords.hash(password),
      })
      .returning({ id: users.id });
    userIds.set(acct.email, created!.id);
    summary.createdUsers++;
  }

  const slug = demo ? config.DEMO_SHOWCASE_WORKSPACE_SLUG : 'acme-demo';
  let [ws] = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.slug, slug));
  if (!ws) {
    [ws] = await db
      .insert(workspaces)
      .values({
        name: demo ? 'FlowForge Showcase' : 'Acme Demo',
        slug,
        maxConcurrentExecutions: demo ? 4 : 20,
      })
      .returning({ id: workspaces.id });
  }
  summary.workspaceId = ws!.id;
  for (const acct of accounts) {
    await db
      .insert(workspaceMembers)
      .values({ workspaceId: ws!.id, userId: userIds.get(acct.email)!, role: acct.role })
      .onConflictDoNothing();
  }

  const owner = accounts[0]!;
  const ownerAuth = {
    userId: userIds.get(owner.email)!,
    email: owner.email,
    displayName: owner.displayName,
  };
  const m = { workspaceId: ws!.id, role: 'owner' as Role };
  for (const file of readdirSync(examplesDir)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    const doc = WorkflowExport.parse(JSON.parse(readFileSync(join(examplesDir, file), 'utf8')));
    const [present] = await db
      .select({ id: workflows.id })
      .from(workflows)
      .where(and(eq(workflows.workspaceId, ws!.id), eq(workflows.name, doc.name)));
    if (present) continue;
    const created = await workflowsService.importDocument(m, ownerAuth, { document: doc }, null);
    summary.importedWorkflows++;
    const blocked = doc.definition.nodes.some((n) => DEMO_BLOCKED_NODES.has(n.type));
    if (demo && blocked) continue;
    await workflowsService.publish(m, ownerAuth, created.id, created.draft.revision, null);
    summary.publishedWorkflows++;
    const manual = doc.definition.nodes.some((n) => n.type === 'manual_trigger');
    if (options.runExamples !== false && manual) {
      await executions.run(
        m,
        ownerAuth,
        created.id,
        { input: file.includes('failure') ? { key: `seed-${Date.now()}` } : {} },
        undefined,
        null,
      );
      summary.executionsStarted++;
    }
  }
  return summary;
}
