import { routes } from '@flowforge/contracts';
import { Controller, Inject, Req } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { AuditService } from '../common/audit.service.js';
import { Endpoint } from '../common/contract.js';
import { constantTimeEqual, parseSignatureHeader, webhookSignature } from '../common/crypto.js';
import { ProblemError, problems } from '../common/problem.js';
import { clientIp } from '../common/request-context.js';
import { RateLimiterService } from '../auth/rate-limiter.service.js';
import { DatabaseService } from '../db/database.service.js';
import { insertQueuedExecution } from '../executions/execution-writer.js';
import { MetricsService } from '../observability/metrics.service.js';
import { RedisService } from '../redis/redis.service.js';
import { WebhookSecretsService } from './webhook-secrets.service.js';

export const SIGNATURE_TOLERANCE_SECONDS = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Headers exposed to the workflow as $trigger.headers. Everything else (cookies, auth, signatures) is dropped. */
const FORWARDED_HEADERS = ['content-type', 'user-agent', 'idempotency-key'];

/** Every authentication failure looks identical: no hint about which check failed. */
const unauthorized = () =>
  new ProblemError(401, 'webhook-unauthorized', 'Webhook authentication failed.');

@Controller()
export class WebhookIngressController {
  constructor(
    private readonly database: DatabaseService,
    private readonly secrets: WebhookSecretsService,
    private readonly limiter: RateLimiterService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly metrics: MetricsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Endpoint(routes.receiveWebhook)
  async receive(@Req() req: FastifyRequest) {
    try {
      const result = await this.handle(req);
      this.metrics.webhookDeliveries.inc({ outcome: result.duplicate ? 'duplicate' : 'accepted' });
      return result;
    } catch (err) {
      const status = err instanceof ProblemError ? err.status : 500;
      this.metrics.webhookDeliveries.inc({
        outcome:
          status === 401
            ? 'unauthorized'
            : status === 429
              ? 'rate_limited'
              : status === 404
                ? 'not_found'
                : 'rejected',
      });
      throw err;
    }
  }

  private async handle(req: FastifyRequest) {
    const webhookId = (req.params as { webhookId?: string }).webhookId ?? '';
    await this.limiter.consume(
      'webhook-ip',
      clientIp(req) ?? 'unknown',
      this.config.RATE_LIMIT_WEBHOOK_PER_MINUTE * 2,
      60,
    );
    if (!UUID.test(webhookId)) throw problems.notFound('Webhook');
    await this.limiter.consume(
      'webhook-endpoint',
      webhookId,
      this.config.RATE_LIMIT_WEBHOOK_PER_MINUTE,
      60,
    );

    const endpoint = (
      await this.database.db
        .execute(sql`SELECT h.id, h.workspace_id, h.workflow_id, h.enabled, h.secret_key_id, h.secret_nonce,
          h.secret_ciphertext, h.secret_version, w.status AS workflow_status, w.latest_version
        FROM webhook_endpoints h JOIN workflows w ON w.id = h.workflow_id WHERE h.id = ${webhookId}`)
    ).rows[0] as
      | {
          id: string;
          workspace_id: string;
          workflow_id: string;
          enabled: boolean;
          secret_key_id: string;
          secret_nonce: Buffer;
          secret_ciphertext: Buffer;
          secret_version: number;
          workflow_status: string;
          latest_version: number | null;
        }
      | undefined;
    if (
      !endpoint ||
      !endpoint.enabled ||
      endpoint.workflow_status !== 'active' ||
      endpoint.latest_version === null
    ) {
      throw problems.notFound('Webhook');
    }

    // 1. Authenticate the exact bytes received, before parsing anything.
    const raw = req.rawBody ?? Buffer.alloc(0);
    const header = req.headers['x-flowforge-signature'];
    const parsed = parseSignatureHeader(typeof header === 'string' ? header : undefined);
    if (!parsed) throw unauthorized();
    if (Math.abs(Math.floor(Date.now() / 1000) - parsed.timestamp) > SIGNATURE_TOLERANCE_SECONDS)
      throw unauthorized();
    let secret: string;
    try {
      secret = this.secrets.reveal({
        workspaceId: endpoint.workspace_id,
        id: endpoint.id,
        secretVersion: endpoint.secret_version,
        secretKeyId: endpoint.secret_key_id,
        secretNonce: endpoint.secret_nonce,
        secretCiphertext: endpoint.secret_ciphertext,
      });
    } catch {
      throw unauthorized();
    }
    const expected = webhookSignature(secret, parsed.timestamp, raw);
    const matched = parsed.signatures.find((s) => constantTimeEqual(s, expected));
    if (!matched) throw unauthorized();

    // 2. Validate the payload.
    if (raw.length > this.config.EXECUTION_MAX_INPUT_BYTES) {
      throw problems.tooLarge(
        `Webhook bodies are limited to ${this.config.EXECUTION_MAX_INPUT_BYTES} bytes.`,
      );
    }
    let body: unknown;
    try {
      body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8'));
    } catch {
      throw new ProblemError(400, 'invalid-json', 'The webhook body must be valid JSON.');
    }

    const idempotency = req.headers['idempotency-key'];
    const deliveryKey =
      typeof idempotency === 'string' && idempotency.length > 0 && idempotency.length <= 190
        ? `idem:${idempotency}`
        : `sig:${matched}`;

    const headers: Record<string, string> = {};
    for (const name of FORWARDED_HEADERS) {
      const v = req.headers[name];
      if (typeof v === 'string') headers[name] = v.slice(0, 512);
    }
    const query: Record<string, string> = {};
    for (const [k, v] of Object.entries((req.query as Record<string, unknown>) ?? {}).slice(
      0,
      50,
    )) {
      if (typeof v === 'string') query[k.slice(0, 100)] = v.slice(0, 1024);
    }

    // 3. Replay protection + execution creation in one transaction.
    const outcome = await this.database.transaction(async (tx) => {
      const inserted =
        await tx.execute(sql`INSERT INTO webhook_deliveries (endpoint_id, delivery_key) VALUES (${endpoint.id}, ${deliveryKey})
          ON CONFLICT DO NOTHING RETURNING endpoint_id`);
      if (inserted.rows.length === 0) {
        const prior = (
          await tx.execute(
            sql`SELECT execution_id FROM webhook_deliveries WHERE endpoint_id = ${endpoint.id} AND delivery_key = ${deliveryKey}`,
          )
        ).rows[0] as { execution_id: string | null } | undefined;
        return { executionId: prior?.execution_id ?? null, duplicate: true };
      }
      const version = (
        await tx.execute(
          sql`SELECT id, version FROM workflow_versions WHERE workflow_id = ${endpoint.workflow_id} AND version = ${endpoint.latest_version}`,
        )
      ).rows[0] as { id: string; version: number };
      const executionId = await insertQueuedExecution(tx, {
        workspaceId: endpoint.workspace_id,
        workflowId: endpoint.workflow_id,
        workflowVersionId: version.id,
        workflowVersion: version.version,
        triggerType: 'webhook',
        triggerInput: { body, headers, query, receivedAt: new Date().toISOString() },
        createdBy: null,
        queueWaitSeconds: this.config.EXECUTION_MAX_QUEUE_WAIT_SECONDS,
      });
      await tx.execute(
        sql`UPDATE webhook_deliveries SET execution_id = ${executionId} WHERE endpoint_id = ${endpoint.id} AND delivery_key = ${deliveryKey}`,
      );
      await tx.execute(
        sql`UPDATE webhook_endpoints SET last_received_at = now() WHERE id = ${endpoint.id}`,
      );
      await this.audit.record(
        {
          workspaceId: endpoint.workspace_id,
          action: 'webhook.received',
          actorType: 'webhook',
          actorUserId: null,
          targetType: 'execution',
          targetId: executionId,
          metadata: { webhookId: endpoint.id },
        },
        req,
        tx,
      );
      return { executionId, duplicate: false };
    });
    if (!outcome.executionId)
      throw problems.conflict('delivery-in-progress', 'This delivery is still being processed.');
    if (!outcome.duplicate) {
      this.metrics.executionsCreated.inc({ trigger: 'webhook' });
      await this.redis.publishExecutionEvent(outcome.executionId);
    }
    return { executionId: outcome.executionId, duplicate: outcome.duplicate };
  }
}
