import { validateWorkflow, type ValidationResult } from '@flowforge/workflow-schema';
import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { AuditService } from '../common/audit.service.js';
import { decodeCursor, encodeCursor, escapeLike } from '../common/cursor.js';
import { iso, userRef } from '../common/format.js';
import { demoRestricted } from '../common/demo.js';
import { ProblemError, problems } from '../common/problem.js';
import type { AuthContext, MembershipContext } from '../common/request-context.js';
import { DatabaseService, type Executor } from '../db/database.service.js';
import { users, workflowDrafts, workflows, workflowVersions } from '../db/schema.js';
import { WebhookSecretsService } from '../webhooks/webhook-secrets.service.js';
import {
  DEFAULT_DEFINITION,
  DEFAULT_PRESENTATION,
  definitionHash,
  findTrigger,
  stripCredentials,
  triggerTypeOf,
  type DefinitionLike,
} from './definition.js';

type Row = Record<string, unknown>;

const SORTS = {
  updated: { column: 'w.updated_at', dir: 'DESC' },
  created: { column: 'w.created_at', dir: 'DESC' },
  name: { column: 'w.name', dir: 'ASC' },
} as const;

/** Summary projection shared by list/detail queries. Column list is explicit on purpose. */
const SUMMARY_SELECT = sql`
  w.id, w.name, w.description, w.status, w.latest_version, w.created_at, w.updated_at,
  d.revision AS draft_revision, d.definition AS draft_definition,
  (lv.source_revision IS NULL OR lv.source_revision <> d.revision) AS has_unpublished_changes,
  cu.id AS created_by_id, cu.email AS created_by_email, cu.display_name AS created_by_name,
  le.id AS last_execution_id, le.status AS last_execution_status, le.created_at AS last_execution_created_at`;

const SUMMARY_FROM = sql`
  FROM workflows w
  JOIN workflow_drafts d ON d.workflow_id = w.id
  LEFT JOIN workflow_versions lv ON lv.workflow_id = w.id AND lv.version = w.latest_version
  LEFT JOIN users cu ON cu.id = w.created_by
  LEFT JOIN LATERAL (
    SELECT e.id, e.status, e.created_at FROM executions e
    WHERE e.workspace_id = w.workspace_id AND e.workflow_id = w.id
    ORDER BY e.created_at DESC, e.id DESC LIMIT 1
  ) le ON true`;

function toDate(v: unknown): Date {
  return v instanceof Date ? v : new Date(String(v));
}

export function mapSummary(r: Row) {
  const draft = r.draft_definition as DefinitionLike;
  return {
    id: r.id as string,
    name: r.name as string,
    description: r.description as string,
    status: r.status as 'active' | 'archived',
    triggerType: triggerTypeOf(draft),
    latestVersion: (r.latest_version as number | null) ?? null,
    draftRevision: r.draft_revision as number,
    hasUnpublishedChanges: Boolean(r.has_unpublished_changes),
    createdBy: userRef(
      r.created_by_id as string | null,
      r.created_by_email as string | null,
      r.created_by_name as string | null,
    ),
    createdAt: iso(toDate(r.created_at)),
    updatedAt: iso(toDate(r.updated_at)),
    lastExecution: r.last_execution_id
      ? {
          id: r.last_execution_id as string,
          status: r.last_execution_status as 'QUEUED',
          createdAt: iso(toDate(r.last_execution_created_at)),
        }
      : null,
  };
}

@Injectable()
export class WorkflowsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly webhookSecrets: WebhookSecretsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  validate(definition: unknown): ValidationResult {
    return validateWorkflow(definition, {
      maxNodes: this.config.WORKFLOW_MAX_NODES,
      maxEdges: this.config.WORKFLOW_MAX_EDGES,
    });
  }

  async list(
    workspaceId: string,
    q: {
      search?: string;
      status: 'active' | 'archived';
      sort: keyof typeof SORTS;
      limit: number;
      cursor?: string;
    },
  ) {
    const sort = SORTS[q.sort];
    const cursor = decodeCursor(q.cursor);
    const where = [sql`w.workspace_id = ${workspaceId}`, sql`w.status = ${q.status}`];
    if (q.search) {
      const pattern = `%${escapeLike(q.search)}%`;
      where.push(sql`(w.name ILIKE ${pattern} OR w.description ILIKE ${pattern})`);
    }
    if (cursor) {
      const col = sql.raw(sort.column);
      const cmp = sql.raw(sort.dir === 'DESC' ? '<' : '>');
      const value =
        q.sort === 'name' ? String(cursor.sortValue) : new Date(String(cursor.sortValue));
      where.push(sql`(${col}, w.id) ${cmp} (${value}, ${cursor.id}::uuid)`);
    }
    const order = sql.raw(`${sort.column} ${sort.dir}, w.id ${sort.dir}`);
    const rows = (
      await this.database.db.execute(
        sql`SELECT ${SUMMARY_SELECT} ${SUMMARY_FROM} WHERE ${sql.join(where, sql` AND `)} ORDER BY ${order} LIMIT ${q.limit + 1}`,
      )
    ).rows as Row[];
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    const nextCursor =
      rows.length > q.limit && last
        ? encodeCursor(
            q.sort === 'name'
              ? String(last.name)
              : toDate(q.sort === 'created' ? last.created_at : last.updated_at).toISOString(),
            String(last.id),
          )
        : null;
    return { items: page.map(mapSummary), nextCursor };
  }

  async recent(workspaceId: string, limit: number) {
    const rows = (
      await this.database.db.execute(
        sql`SELECT ${SUMMARY_SELECT} ${SUMMARY_FROM} WHERE w.workspace_id = ${workspaceId} AND w.status = 'active' ORDER BY w.updated_at DESC, w.id DESC LIMIT ${limit}`,
      )
    ).rows as Row[];
    return rows.map(mapSummary);
  }

  async detail(workspaceId: string, workflowId: string, executor: Executor = this.database.db) {
    const rows = (
      await executor.execute(
        sql`SELECT ${SUMMARY_SELECT}, d.presentation AS draft_presentation, d.updated_at AS draft_updated_at,
              du.id AS draft_by_id, du.email AS draft_by_email, du.display_name AS draft_by_name
            ${SUMMARY_FROM}
            LEFT JOIN users du ON du.id = d.updated_by
            WHERE w.workspace_id = ${workspaceId} AND w.id = ${workflowId}`,
      )
    ).rows as Row[];
    const r = rows[0];
    if (!r) throw problems.notFound('Workflow');
    return {
      ...mapSummary(r),
      draft: {
        definition: r.draft_definition as DefinitionLike,
        presentation: (r.draft_presentation as Record<string, unknown>) ?? {},
        revision: r.draft_revision as number,
        updatedAt: iso(toDate(r.draft_updated_at)),
        updatedBy: userRef(
          r.draft_by_id as string | null,
          r.draft_by_email as string | null,
          r.draft_by_name as string | null,
        ),
      },
    };
  }

  async create(
    m: MembershipContext,
    auth: Pick<AuthContext, 'userId'>,
    body: {
      name: string;
      description: string;
      definition?: DefinitionLike | Record<string, unknown>;
      presentation?: Record<string, unknown>;
    },
    req: FastifyRequest | null,
    auditAction = 'workflow.created',
  ) {
    const id = await this.database.transaction(async (tx) => {
      const [wf] = await tx
        .insert(workflows)
        .values({
          workspaceId: m.workspaceId,
          name: body.name,
          description: body.description,
          createdBy: auth.userId,
        })
        .returning({ id: workflows.id });
      await tx.insert(workflowDrafts).values({
        workflowId: wf!.id,
        workspaceId: m.workspaceId,
        definition: (body.definition ?? DEFAULT_DEFINITION) as Record<string, unknown>,
        presentation: body.presentation ?? (body.definition ? {} : DEFAULT_PRESENTATION),
        updatedBy: auth.userId,
      });
      await this.audit.record(
        {
          workspaceId: m.workspaceId,
          action: auditAction,
          targetType: 'workflow',
          targetId: wf!.id,
        },
        req,
        tx,
      );
      return wf!.id;
    });
    return this.detail(m.workspaceId, id);
  }

  async update(
    m: MembershipContext,
    workflowId: string,
    body: { name?: string; description?: string; status?: 'active' | 'archived' },
    req: FastifyRequest,
  ) {
    await this.database.transaction(async (tx) => {
      const set: Record<string, unknown> = { updatedAt: sql`now()` };
      if (body.name !== undefined) set.name = body.name;
      if (body.description !== undefined) set.description = body.description;
      if (body.status !== undefined) {
        set.status = body.status;
        set.archivedAt = body.status === 'archived' ? sql`now()` : null;
      }
      const rows = await tx
        .update(workflows)
        .set(set)
        .where(and(eq(workflows.id, workflowId), eq(workflows.workspaceId, m.workspaceId)))
        .returning({ id: workflows.id });
      if (rows.length === 0) throw problems.notFound('Workflow');
      const action =
        body.status === 'archived'
          ? 'workflow.archived'
          : body.status === 'active'
            ? 'workflow.restored'
            : 'workflow.updated';
      await this.audit.record(
        {
          workspaceId: m.workspaceId,
          action,
          targetType: 'workflow',
          targetId: workflowId,
          metadata: { fields: Object.keys(body) },
        },
        req,
        tx,
      );
    });
    return this.detail(m.workspaceId, workflowId);
  }

  /**
   * Optimistic concurrency: the UPDATE only applies when the stored revision equals the one the
   * editor loaded. Otherwise the caller gets 409 with the current revision and must reload/merge.
   */
  async saveDraft(
    m: MembershipContext,
    auth: AuthContext,
    workflowId: string,
    body: {
      revision: number;
      definition: Record<string, unknown>;
      presentation: Record<string, unknown>;
    },
  ) {
    return this.database.transaction(async (tx) => {
      const [wf] = await tx
        .select({ status: workflows.status })
        .from(workflows)
        .where(and(eq(workflows.id, workflowId), eq(workflows.workspaceId, m.workspaceId)));
      if (!wf) throw problems.notFound('Workflow');
      if (wf.status === 'archived')
        throw problems.conflict('workflow-archived', 'Restore the workflow before editing it.');
      const [updated] = await tx
        .update(workflowDrafts)
        .set({
          definition: body.definition,
          presentation: body.presentation,
          revision: sql`${workflowDrafts.revision} + 1`,
          updatedBy: auth.userId,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(workflowDrafts.workflowId, workflowId),
            eq(workflowDrafts.workspaceId, m.workspaceId),
            eq(workflowDrafts.revision, body.revision),
          ),
        )
        .returning({ revision: workflowDrafts.revision, updatedAt: workflowDrafts.updatedAt });
      if (!updated) {
        const [current] = await tx
          .select({ revision: workflowDrafts.revision })
          .from(workflowDrafts)
          .where(eq(workflowDrafts.workflowId, workflowId));
        throw problems.conflict(
          'draft-revision-conflict',
          'The draft was changed by someone else. Reload to continue.',
          {
            currentRevision: current?.revision ?? null,
          },
        );
      }
      await tx
        .update(workflows)
        .set({ updatedAt: sql`now()` })
        .where(eq(workflows.id, workflowId));
      return {
        revision: updated.revision,
        updatedAt: iso(updated.updatedAt),
        validation: this.validate(body.definition),
      };
    });
  }

  async validateStored(m: MembershipContext, workflowId: string, definition?: unknown) {
    if (definition !== undefined) {
      await this.assertExists(m.workspaceId, workflowId);
      return this.validate(definition);
    }
    const [draft] = await this.database.db
      .select({ definition: workflowDrafts.definition })
      .from(workflowDrafts)
      .where(
        and(
          eq(workflowDrafts.workflowId, workflowId),
          eq(workflowDrafts.workspaceId, m.workspaceId),
        ),
      );
    if (!draft) throw problems.notFound('Workflow');
    return this.validate(draft.definition);
  }

  private async assertExists(workspaceId: string, workflowId: string) {
    const [wf] = await this.database.db
      .select({ id: workflows.id })
      .from(workflows)
      .where(and(eq(workflows.id, workflowId), eq(workflows.workspaceId, workspaceId)));
    if (!wf) throw problems.notFound('Workflow');
  }

  /**
   * Publishes the draft atomically. The workflow row lock serializes concurrent publishers, so
   * version numbers are gap-free and each version is a validated, immutable snapshot.
   */
  async publish(
    m: MembershipContext,
    auth: Pick<AuthContext, 'userId' | 'email' | 'displayName'>,
    workflowId: string,
    revision: number,
    req: FastifyRequest | null,
  ) {
    return this.database.transaction(async (tx) => {
      const [wf] = await tx
        .select({
          id: workflows.id,
          status: workflows.status,
          latestVersion: workflows.latestVersion,
        })
        .from(workflows)
        .where(and(eq(workflows.id, workflowId), eq(workflows.workspaceId, m.workspaceId)))
        .for('update');
      if (!wf) throw problems.notFound('Workflow');
      if (wf.status === 'archived')
        throw problems.conflict('workflow-archived', 'Restore the workflow before publishing it.');
      const [draft] = await tx
        .select()
        .from(workflowDrafts)
        .where(eq(workflowDrafts.workflowId, workflowId));
      if (!draft) throw problems.notFound('Workflow');
      if (draft.revision !== revision) {
        throw problems.conflict(
          'draft-revision-conflict',
          'The draft changed since you loaded it. Reload before publishing.',
          {
            currentRevision: draft.revision,
          },
        );
      }
      const validation = this.validate(draft.definition);
      if (!validation.valid) {
        throw new ProblemError(422, 'workflow-invalid', 'The workflow has validation errors.', {
          errors: validation.errors.map((e) => ({
            path: e.path ?? (e.nodeId ? `/nodes/${e.nodeId}` : '/'),
            message: e.message,
            code: e.code,
          })),
          validation,
        });
      }
      const definition = draft.definition as DefinitionLike;
      if (this.config.demo) {
        const blocked = definition.nodes.filter(
          (n) => n.type === 'webhook_trigger' || n.type === 'email_notification',
        );
        if (blocked.length > 0) {
          throw demoRestricted(
            `The public demo cannot publish workflows with webhook triggers or email notifications (${blocked.map((n) => n.id).join(', ')}).`,
            422,
          );
        }
      }
      const version = (wf.latestVersion ?? 0) + 1;
      const [created] = await tx
        .insert(workflowVersions)
        .values({
          workspaceId: m.workspaceId,
          workflowId,
          version,
          schemaVersion: definition.schemaVersion,
          definition: draft.definition,
          definitionHash: definitionHash(draft.definition),
          presentation: draft.presentation,
          sourceRevision: draft.revision,
          publishedBy: auth.userId,
        })
        .returning();
      await tx
        .update(workflows)
        .set({ latestVersion: version, updatedAt: sql`now()` })
        .where(eq(workflows.id, workflowId));

      const trigger = findTrigger(definition);
      if (trigger?.type === 'schedule_trigger') {
        const cfg = trigger.config as {
          cron: string;
          timezone: string;
          missedRunPolicy?: 'skip' | 'catch_up_one';
        };
        // next_fire_at NULL + config_version bump tells the scheduler to (re)plan this schedule.
        await tx.execute(sql`
          INSERT INTO workflow_schedules (workspace_id, workflow_id, cron_expression, timezone, missed_run_policy, enabled, next_fire_at)
          VALUES (${m.workspaceId}, ${workflowId}, ${cfg.cron}, ${cfg.timezone}, ${cfg.missedRunPolicy ?? 'catch_up_one'}, true, NULL)
          ON CONFLICT (workflow_id) DO UPDATE SET
            cron_expression = EXCLUDED.cron_expression,
            timezone = EXCLUDED.timezone,
            missed_run_policy = EXCLUDED.missed_run_policy,
            next_fire_at = NULL,
            last_error = NULL,
            config_version = workflow_schedules.config_version + 1,
            updated_at = now()`);
      } else {
        await tx.execute(
          sql`DELETE FROM workflow_schedules WHERE workflow_id = ${workflowId} AND workspace_id = ${m.workspaceId}`,
        );
      }
      const webhook = await this.webhookSecrets.syncForPublish(
        tx,
        m.workspaceId,
        workflowId,
        trigger?.type === 'webhook_trigger',
      );

      await this.audit.record(
        {
          workspaceId: m.workspaceId,
          action: 'workflow.published',
          targetType: 'workflow',
          targetId: workflowId,
          metadata: { version, definitionHash: created!.definitionHash },
        },
        req,
        tx,
      );
      return {
        version: {
          id: created!.id,
          version,
          definitionHash: created!.definitionHash,
          sourceRevision: created!.sourceRevision,
          publishedAt: iso(created!.publishedAt),
          publishedBy: { id: auth.userId, email: auth.email, displayName: auth.displayName },
        },
        webhook,
      };
    });
  }

  async listVersions(workspaceId: string, workflowId: string) {
    await this.assertExists(workspaceId, workflowId);
    const rows = await this.database.db
      .select({
        id: workflowVersions.id,
        version: workflowVersions.version,
        definitionHash: workflowVersions.definitionHash,
        sourceRevision: workflowVersions.sourceRevision,
        publishedAt: workflowVersions.publishedAt,
        uid: users.id,
        email: users.email,
        name: users.displayName,
      })
      .from(workflowVersions)
      .leftJoin(users, eq(users.id, workflowVersions.publishedBy))
      .where(
        and(
          eq(workflowVersions.workflowId, workflowId),
          eq(workflowVersions.workspaceId, workspaceId),
        ),
      )
      .orderBy(desc(workflowVersions.version))
      .limit(500);
    return {
      items: rows.map((r) => ({
        id: r.id,
        version: r.version,
        definitionHash: r.definitionHash,
        sourceRevision: r.sourceRevision,
        publishedAt: iso(r.publishedAt),
        publishedBy: userRef(r.uid, r.email, r.name),
      })),
    };
  }

  async getVersion(workspaceId: string, workflowId: string, version: number) {
    const [r] = await this.database.db
      .select({
        v: workflowVersions,
        uid: users.id,
        email: users.email,
        name: users.displayName,
      })
      .from(workflowVersions)
      .leftJoin(users, eq(users.id, workflowVersions.publishedBy))
      .where(
        and(
          eq(workflowVersions.workflowId, workflowId),
          eq(workflowVersions.workspaceId, workspaceId),
          eq(workflowVersions.version, version),
        ),
      );
    if (!r) throw problems.notFound('Version');
    return {
      id: r.v.id,
      version: r.v.version,
      definitionHash: r.v.definitionHash,
      sourceRevision: r.v.sourceRevision,
      publishedAt: iso(r.v.publishedAt),
      publishedBy: userRef(r.uid, r.email, r.name),
      definition: r.v.definition,
      presentation: r.v.presentation,
    };
  }

  async restoreVersion(
    m: MembershipContext,
    auth: AuthContext,
    workflowId: string,
    version: number,
    revision: number,
    req: FastifyRequest,
  ) {
    const v = await this.getVersion(m.workspaceId, workflowId, version);
    await this.saveDraft(m, auth, workflowId, {
      revision,
      definition: v.definition,
      presentation: v.presentation,
    });
    await this.audit.record(
      {
        workspaceId: m.workspaceId,
        action: 'workflow.version_restored',
        targetType: 'workflow',
        targetId: workflowId,
        metadata: { version },
      },
      req,
    );
    return this.detail(m.workspaceId, workflowId);
  }

  async duplicate(
    m: MembershipContext,
    auth: AuthContext,
    workflowId: string,
    name: string | undefined,
    req: FastifyRequest,
  ) {
    const source = await this.detail(m.workspaceId, workflowId);
    return this.create(
      m,
      auth,
      {
        name: name ?? `${source.name} (copy)`.slice(0, 120),
        description: source.description,
        definition: source.draft.definition,
        presentation: source.draft.presentation,
      },
      req,
      'workflow.duplicated',
    );
  }

  async exportDocument(workspaceId: string, workflowId: string) {
    const wf = await this.detail(workspaceId, workflowId);
    const { definition, required } = stripCredentials(wf.draft.definition);
    return {
      format: 'flowforge.workflow' as const,
      exportVersion: 1 as const,
      name: wf.name,
      description: wf.description,
      definition,
      presentation: wf.draft.presentation,
      requiredCredentials: required,
    };
  }

  async importDocument(
    m: MembershipContext,
    auth: Pick<AuthContext, 'userId'>,
    body: {
      document: {
        name: string;
        description: string;
        definition: Record<string, unknown>;
        presentation: Record<string, unknown>;
      };
      name?: string;
    },
    req: FastifyRequest | null,
  ) {
    return this.create(
      m,
      auth,
      {
        name: body.name ?? body.document.name,
        description: body.document.description,
        definition: body.document.definition,
        presentation: body.document.presentation,
      },
      req,
      'workflow.imported',
    );
  }
}
