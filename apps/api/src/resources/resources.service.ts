import { NODE_REGISTRY } from '@flowforge/workflow-schema';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { AuditService } from '../common/audit.service.js';
import { decodeCursor, encodeCursor } from '../common/cursor.js';
import { iso, isoOrNull, userRef } from '../common/format.js';
import { problems } from '../common/problem.js';
import type { MembershipContext } from '../common/request-context.js';
import { DatabaseService } from '../db/database.service.js';
import { WebhookSecretsService, newWebhookSecret } from '../webhooks/webhook-secrets.service.js';

type Row = Record<string, unknown>;
const d = (v: unknown) =>
  v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v));

@Injectable()
export class ResourcesService implements OnModuleInit {
  private nodeTypes: unknown[] = [];

  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly webhookSecrets: WebhookSecretsService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.nodeTypes = await Promise.all(
      NODE_REGISTRY.map(async (n) => {
        const url = import.meta.resolve(
          `@flowforge/workflow-schema/schema/nodes/${n.type}.v${n.typeVersion}.schema.json`,
        );
        const configSchema: unknown = JSON.parse(await readFile(fileURLToPath(url), 'utf8'));
        return {
          type: n.type,
          typeVersion: n.typeVersion,
          category: n.category,
          label: n.label,
          description: n.description,
          sourceHandles: n.sourceHandles,
          targetHandles: n.targetHandles,
          multipleInputs: n.multipleInputs ?? false,
          supportsRetry: n.supportsRetry,
          supportsTimeout: n.supportsTimeout,
          defaultTimeoutMs: n.defaultTimeoutMs ?? null,
          maxTimeoutMs: n.maxTimeoutMs ?? null,
          configSchema,
        };
      }),
    );
  }

  listNodeTypes() {
    return { items: this.nodeTypes };
  }

  // ---- Schedules -----------------------------------------------------------------------

  private async schedules(workspaceId: string, id?: string) {
    const rows = (
      await this.database.db
        .execute(sql`SELECT s.id, s.workflow_id, w.name AS workflow_name, s.cron_expression, s.timezone, s.missed_run_policy,
          s.enabled, s.next_fire_at, s.last_fire_at, s.last_execution_id, s.last_error, s.updated_at
        FROM workflow_schedules s JOIN workflows w ON w.id = s.workflow_id
        WHERE s.workspace_id = ${workspaceId} ${id ? sql`AND s.id = ${id}` : sql``}
        ORDER BY w.name, s.id LIMIT 500`)
    ).rows as Row[];
    return rows.map((r) => ({
      id: r.id as string,
      workflowId: r.workflow_id as string,
      workflowName: r.workflow_name as string,
      cronExpression: r.cron_expression as string,
      timezone: r.timezone as string,
      missedRunPolicy: r.missed_run_policy as 'skip',
      enabled: Boolean(r.enabled),
      nextFireAt: isoOrNull(d(r.next_fire_at)),
      lastFireAt: isoOrNull(d(r.last_fire_at)),
      lastExecutionId: (r.last_execution_id as string | null) ?? null,
      lastError: (r.last_error as string | null) ?? null,
      updatedAt: iso(d(r.updated_at)!),
    }));
  }

  async listSchedules(workspaceId: string) {
    return { items: await this.schedules(workspaceId) };
  }

  /** Any change resets next_fire_at so the scheduler replans from "now" (no backlog replay). */
  async updateSchedule(m: MembershipContext, id: string, enabled: boolean, req: FastifyRequest) {
    const res = await this.database.db.execute(sql`UPDATE workflow_schedules
        SET enabled = ${enabled}, next_fire_at = NULL, config_version = config_version + 1, updated_at = now()
        WHERE workspace_id = ${m.workspaceId} AND id = ${id} RETURNING id`);
    if (res.rows.length === 0) throw problems.notFound('Schedule');
    await this.audit.record(
      {
        workspaceId: m.workspaceId,
        action: enabled ? 'schedule.enabled' : 'schedule.disabled',
        targetType: 'schedule',
        targetId: id,
      },
      req,
    );
    return (await this.schedules(m.workspaceId, id))[0]!;
  }

  // ---- Webhooks ------------------------------------------------------------------------

  private async webhooks(workspaceId: string, filter: { id?: string; workflowId?: string } = {}) {
    const rows = (
      await this.database.db
        .execute(sql`SELECT h.id, h.workflow_id, w.name AS workflow_name, h.enabled, h.secret_version, h.created_at, h.last_received_at
        FROM webhook_endpoints h JOIN workflows w ON w.id = h.workflow_id
        WHERE h.workspace_id = ${workspaceId}
          ${filter.id ? sql`AND h.id = ${filter.id}` : sql``}
          ${filter.workflowId ? sql`AND h.workflow_id = ${filter.workflowId}` : sql``}
        ORDER BY w.name, h.id LIMIT 500`)
    ).rows as Row[];
    return rows.map((r) => ({
      id: r.id as string,
      workflowId: r.workflow_id as string,
      workflowName: r.workflow_name as string,
      url: this.webhookSecrets.url(r.id as string),
      enabled: Boolean(r.enabled),
      secretVersion: Number(r.secret_version),
      createdAt: iso(d(r.created_at)!),
      lastReceivedAt: isoOrNull(d(r.last_received_at)),
    }));
  }

  async listWebhooks(workspaceId: string) {
    return { items: await this.webhooks(workspaceId) };
  }

  async workflowWebhook(workspaceId: string, workflowId: string) {
    const [hook] = await this.webhooks(workspaceId, { workflowId });
    if (!hook) throw problems.notFound('Webhook');
    return hook;
  }

  async updateWebhook(m: MembershipContext, id: string, enabled: boolean, req: FastifyRequest) {
    const res = await this.database.db
      .execute(sql`UPDATE webhook_endpoints SET enabled = ${enabled}, updated_at = now()
        WHERE workspace_id = ${m.workspaceId} AND id = ${id} RETURNING id`);
    if (res.rows.length === 0) throw problems.notFound('Webhook');
    await this.audit.record(
      {
        workspaceId: m.workspaceId,
        action: enabled ? 'webhook.enabled' : 'webhook.disabled',
        targetType: 'webhook',
        targetId: id,
      },
      req,
    );
    return (await this.webhooks(m.workspaceId, { id }))[0]!;
  }

  async rotateWebhookSecret(m: MembershipContext, id: string, req: FastifyRequest) {
    const secret = newWebhookSecret();
    await this.database.transaction(async (tx) => {
      const r = (
        await tx.execute(
          sql`SELECT secret_version FROM webhook_endpoints WHERE workspace_id = ${m.workspaceId} AND id = ${id} FOR UPDATE`,
        )
      ).rows[0] as { secret_version: number } | undefined;
      if (!r) throw problems.notFound('Webhook');
      const version = r.secret_version + 1;
      const sealed = this.webhookSecrets.seal(m.workspaceId, id, version, secret);
      await tx.execute(sql`UPDATE webhook_endpoints SET secret_version = ${version}, secret_key_id = ${sealed.keyId}, secret_nonce = ${sealed.nonce},
          secret_ciphertext = ${sealed.ciphertext}, updated_at = now() WHERE id = ${id}`);
      await this.audit.record(
        {
          workspaceId: m.workspaceId,
          action: 'webhook.secret_rotated',
          targetType: 'webhook',
          targetId: id,
          metadata: { secretVersion: version },
        },
        req,
        tx,
      );
    });
    return { endpoint: (await this.webhooks(m.workspaceId, { id }))[0]!, secret };
  }

  // ---- Audit ---------------------------------------------------------------------------

  async listAudit(workspaceId: string, q: { action?: string; limit: number; cursor?: string }) {
    const cursor = decodeCursor(q.cursor);
    const rows = (
      await this.database.db
        .execute(sql`SELECT a.id, a.action, a.actor_type, a.target_type, a.target_id, a.metadata, host(a.ip_address) AS ip,
          a.request_id, a.created_at, u.id AS uid, u.email, u.display_name
        FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id
        WHERE a.workspace_id = ${workspaceId}
          ${q.action ? sql`AND a.action = ${q.action}` : sql``}
          ${cursor ? sql`AND (a.created_at, a.id) < (${new Date(String(cursor.sortValue))}, ${cursor.id}::uuid)` : sql``}
        ORDER BY a.created_at DESC, a.id DESC LIMIT ${q.limit + 1}`)
    ).rows as Row[];
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id as string,
        action: r.action as string,
        actorType: r.actor_type as 'user',
        actor: userRef(
          r.uid as string | null,
          r.email as string | null,
          r.display_name as string | null,
        ),
        targetType: (r.target_type as string | null) ?? null,
        targetId: (r.target_id as string | null) ?? null,
        metadata: (r.metadata as Record<string, unknown>) ?? {},
        ipAddress: (r.ip as string | null) ?? null,
        requestId: (r.request_id as string | null) ?? null,
        createdAt: iso(d(r.created_at)!),
      })),
      nextCursor:
        rows.length > q.limit && last
          ? encodeCursor(d(last.created_at)!.toISOString(), String(last.id))
          : null,
    };
  }
}
