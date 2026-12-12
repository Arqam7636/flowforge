import { canonicalJson } from '@flowforge/workflow-schema';
import { hasPermission, type ExecutionStatus } from '@flowforge/contracts';
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { RateLimiterService } from '../auth/rate-limiter.service.js';
import { AuditService } from '../common/audit.service.js';
import { sha256Hex } from '../common/crypto.js';
import { decodeCursor, encodeCursor, escapeLike } from '../common/cursor.js';
import { durationMs, iso, isoOrNull } from '../common/format.js';
import { ProblemError, problems } from '../common/problem.js';
import type { AuthContext, MembershipContext } from '../common/request-context.js';
import { DatabaseService, type Executor } from '../db/database.service.js';
import { RedisService } from '../redis/redis.service.js';
import { appendEvent, insertQueuedExecution } from './execution-writer.js';

type Row = Record<string, unknown>;

export const OUTPUT_PREVIEW_BYTES = 64 * 1024;
const IDEMPOTENCY_TTL_SECONDS = 24 * 3600;
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT']);

const toDate = (v: unknown): Date | null =>
  v === null || v === undefined ? null : v instanceof Date ? v : new Date(String(v));

/** Maps the engine's sanitized error JSON to the contract shape without trusting its structure. */
export function mapError(raw: unknown, fallbackNodeId?: string | null) {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  const code = typeof e.code === 'string' ? e.code : 'error';
  const message = typeof e.message === 'string' ? e.message : code;
  const nodeId = typeof e.nodeId === 'string' ? e.nodeId : (fallbackNodeId ?? undefined);
  return { code, message, ...(nodeId ? { nodeId } : {}) };
}

const SUMMARY_COLUMNS = sql`
  e.id, e.workflow_id, w.name AS workflow_name, e.workflow_version, e.status, e.trigger_type,
  e.rerun_of_execution_id, e.created_at, e.started_at, e.finished_at, e.error`;

export function mapExecutionSummary(r: Row) {
  const started = toDate(r.started_at);
  const finished = toDate(r.finished_at);
  return {
    id: r.id as string,
    workflowId: r.workflow_id as string,
    workflowName: r.workflow_name as string,
    workflowVersion: Number(r.workflow_version),
    status: r.status as ExecutionStatus,
    triggerType: r.trigger_type as 'manual' | 'webhook' | 'schedule',
    rerunOfExecutionId: (r.rerun_of_execution_id as string | null) ?? null,
    createdAt: iso(toDate(r.created_at)!),
    startedAt: isoOrNull(started),
    finishedAt: isoOrNull(finished),
    durationMs: durationMs(started, finished),
    error: mapError(r.error),
  };
}

@Injectable()
export class ExecutionsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly limiter: RateLimiterService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async summary(workspaceId: string, executionId: string, executor: Executor = this.database.db) {
    const r = (
      await executor.execute(sql`SELECT ${SUMMARY_COLUMNS} FROM executions e JOIN workflows w ON w.id = e.workflow_id
        WHERE e.workspace_id = ${workspaceId} AND e.id = ${executionId}`)
    ).rows[0] as Row | undefined;
    if (!r) throw problems.notFound('Execution');
    return mapExecutionSummary(r);
  }

  /**
   * Runs `create` under an Idempotency-Key. An advisory transaction lock on the key serializes
   * concurrent duplicates; the second request then finds the stored response and replays it.
   */
  private async withIdempotency<T>(
    workspaceId: string,
    scope: string,
    key: string | undefined,
    fingerprintSource: unknown,
    create: (tx: Executor) => Promise<T>,
  ): Promise<{ value: T; replayed: boolean; executionId?: string }> {
    if (!key) {
      const value = await this.database.transaction((tx) => create(tx));
      return { value, replayed: false };
    }
    if (key.length > 255 || !/^[\x21-\x7e]+$/.test(key))
      throw problems.badRequest('Idempotency-Key must be 1-255 visible ASCII characters.');
    const fingerprint = sha256Hex(canonicalJson(fingerprintSource));
    return this.database.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${workspaceId}|${scope}|${key}`}, 0))`,
      );
      const existing = (
        await tx.execute(sql`SELECT request_fingerprint, response_body FROM idempotency_records
          WHERE workspace_id = ${workspaceId} AND scope = ${scope} AND idempotency_key = ${key} AND expires_at > now()`)
      ).rows[0] as { request_fingerprint: string; response_body: T } | undefined;
      if (existing) {
        if (existing.request_fingerprint !== fingerprint) {
          throw problems.conflict(
            'idempotency-key-reuse',
            'This Idempotency-Key was already used with a different request.',
          );
        }
        return { value: existing.response_body, replayed: true };
      }
      await tx.execute(
        sql`DELETE FROM idempotency_records WHERE workspace_id = ${workspaceId} AND scope = ${scope} AND idempotency_key = ${key}`,
      );
      const value = await create(tx);
      await tx.execute(sql`
        INSERT INTO idempotency_records (workspace_id, scope, idempotency_key, request_fingerprint, response_status, response_body, expires_at)
        VALUES (${workspaceId}, ${scope}, ${key}, ${fingerprint}, 202, ${JSON.stringify(value)}::jsonb, now() + make_interval(secs => ${IDEMPOTENCY_TTL_SECONDS}))`);
      return { value, replayed: false };
    });
  }

  /** Per-workspace creation rate (all modes) plus the demo hourly quota. */
  private async assertCreationAllowed(workspaceId: string): Promise<void> {
    await this.limiter.consume(
      'executions',
      workspaceId,
      this.config.RATE_LIMIT_EXECUTIONS_PER_MINUTE,
      60,
    );
    if (!this.config.demo) return;
    const r = (
      await this.database.db.execute(
        sql`SELECT count(*)::int AS n FROM executions WHERE workspace_id = ${workspaceId} AND created_at > now() - interval '1 hour'`,
      )
    ).rows[0] as { n: number };
    if (r.n >= this.config.DEMO_MAX_EXECUTIONS_PER_HOUR) {
      throw new ProblemError(
        429,
        'quota-exceeded',
        `The demo allows ${this.config.DEMO_MAX_EXECUTIONS_PER_HOUR} executions per hour per workspace.`,
        {
          retryAfterSeconds: 600,
        },
      );
    }
  }

  private assertInputSize(input: unknown): void {
    const bytes = Buffer.byteLength(JSON.stringify(input ?? null), 'utf8');
    if (bytes > this.config.EXECUTION_MAX_INPUT_BYTES) {
      throw problems.tooLarge(
        `Execution input is ${bytes} bytes; the limit is ${this.config.EXECUTION_MAX_INPUT_BYTES}.`,
      );
    }
  }

  async run(
    m: MembershipContext,
    auth: Pick<AuthContext, 'userId'>,
    workflowId: string,
    body: { input: unknown; version?: number },
    idempotencyKey: string | undefined,
    req: FastifyRequest | null,
  ) {
    this.assertInputSize(body.input);
    await this.assertCreationAllowed(m.workspaceId);
    const result = await this.withIdempotency(
      m.workspaceId,
      `execution.create:${workflowId}`,
      idempotencyKey,
      { workflowId, body },
      async (tx) => {
        const wf = (
          await tx.execute(
            sql`SELECT id, status, latest_version FROM workflows WHERE workspace_id = ${m.workspaceId} AND id = ${workflowId}`,
          )
        ).rows[0] as { status: string; latest_version: number | null } | undefined;
        if (!wf) throw problems.notFound('Workflow');
        if (wf.status === 'archived')
          throw problems.conflict('workflow-archived', 'Archived workflows cannot be executed.');
        const versionNumber = body.version ?? wf.latest_version;
        if (versionNumber === null || versionNumber === undefined) {
          throw problems.conflict(
            'workflow-not-published',
            'Publish the workflow before running it.',
          );
        }
        const v = (
          await tx.execute(
            sql`SELECT id, version FROM workflow_versions WHERE workspace_id = ${m.workspaceId} AND workflow_id = ${workflowId} AND version = ${versionNumber}`,
          )
        ).rows[0] as { id: string; version: number } | undefined;
        if (!v) throw problems.notFound('Version');
        const id = await insertQueuedExecution(tx, {
          workspaceId: m.workspaceId,
          workflowId,
          workflowVersionId: v.id,
          workflowVersion: v.version,
          triggerType: 'manual',
          triggerInput: { body: body.input ?? {} },
          createdBy: auth.userId,
          queueWaitSeconds: this.config.EXECUTION_MAX_QUEUE_WAIT_SECONDS,
        });
        await this.audit.record(
          {
            workspaceId: m.workspaceId,
            action: 'execution.started',
            targetType: 'execution',
            targetId: id,
            metadata: { workflowId, version: v.version },
          },
          req,
          tx,
        );
        return this.summary(m.workspaceId, id, tx);
      },
    );
    if (!result.replayed) await this.redis.publishExecutionEvent(result.value.id);
    return result.value;
  }

  async rerun(
    m: MembershipContext,
    auth: AuthContext,
    executionId: string,
    idempotencyKey: string | undefined,
    req: FastifyRequest,
  ) {
    await this.assertCreationAllowed(m.workspaceId);
    const result = await this.withIdempotency(
      m.workspaceId,
      `execution.rerun:${executionId}`,
      idempotencyKey,
      { executionId },
      async (tx) => {
        const src = (
          await tx.execute(sql`SELECT e.workflow_id, e.workflow_version_id, e.workflow_version, e.trigger_input, w.status
          FROM executions e JOIN workflows w ON w.id = e.workflow_id
          WHERE e.workspace_id = ${m.workspaceId} AND e.id = ${executionId}`)
        ).rows[0] as
          | {
              workflow_id: string;
              workflow_version_id: string;
              workflow_version: number;
              trigger_input: unknown;
              status: string;
            }
          | undefined;
        if (!src) throw problems.notFound('Execution');
        if (src.status === 'archived')
          throw problems.conflict('workflow-archived', 'Archived workflows cannot be executed.');
        const id = await insertQueuedExecution(tx, {
          workspaceId: m.workspaceId,
          workflowId: src.workflow_id,
          workflowVersionId: src.workflow_version_id,
          workflowVersion: src.workflow_version,
          triggerType: 'manual',
          triggerInput: src.trigger_input,
          createdBy: auth.userId,
          rerunOfExecutionId: executionId,
          queueWaitSeconds: this.config.EXECUTION_MAX_QUEUE_WAIT_SECONDS,
        });
        await this.audit.record(
          {
            workspaceId: m.workspaceId,
            action: 'execution.rerun',
            targetType: 'execution',
            targetId: id,
            metadata: { rerunOf: executionId },
          },
          req,
          tx,
        );
        return this.summary(m.workspaceId, id, tx);
      },
    );
    if (!result.replayed) await this.redis.publishExecutionEvent(result.value.id);
    return result.value;
  }

  async list(
    workspaceId: string,
    q: {
      limit: number;
      cursor?: string;
      workflowId?: string;
      status?: ExecutionStatus[];
      triggerType?: string;
      from?: string;
      to?: string;
      search?: string;
    },
  ) {
    const where = [sql`e.workspace_id = ${workspaceId}`];
    if (q.workflowId) where.push(sql`e.workflow_id = ${q.workflowId}`);
    if (q.status && q.status.length > 0)
      where.push(
        sql`e.status IN (${sql.join(
          q.status.map((s) => sql`${s}`),
          sql`, `,
        )})`,
      );
    if (q.triggerType) where.push(sql`e.trigger_type = ${q.triggerType}`);
    if (q.from) where.push(sql`e.created_at >= ${new Date(q.from)}`);
    if (q.to) where.push(sql`e.created_at < ${new Date(q.to)}`);
    if (q.search) {
      const s = q.search.toLowerCase();
      if (/^[0-9a-f-]{4,36}$/.test(s)) {
        where.push(
          sql`(e.id::text LIKE ${`${escapeLike(s)}%`} OR w.name ILIKE ${`%${escapeLike(q.search)}%`})`,
        );
      } else {
        where.push(sql`w.name ILIKE ${`%${escapeLike(q.search)}%`}`);
      }
    }
    const cursor = decodeCursor(q.cursor);
    if (cursor)
      where.push(
        sql`(e.created_at, e.id) < (${new Date(String(cursor.sortValue))}, ${cursor.id}::uuid)`,
      );
    const rows = (
      await this.database.db
        .execute(sql`SELECT ${SUMMARY_COLUMNS} FROM executions e JOIN workflows w ON w.id = e.workflow_id
        WHERE ${sql.join(where, sql` AND `)} ORDER BY e.created_at DESC, e.id DESC LIMIT ${q.limit + 1}`)
    ).rows as Row[];
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(mapExecutionSummary),
      nextCursor:
        rows.length > q.limit && last
          ? encodeCursor(toDate(last.created_at)!.toISOString(), String(last.id))
          : null,
    };
  }

  async detail(m: MembershipContext, executionId: string) {
    const r = (
      await this.database.db
        .execute(sql`SELECT ${SUMMARY_COLUMNS}, e.stop_reason, e.cancel_requested_at, e.deadline_at, e.scheduled_for,
          e.trigger_input, e.event_seq, v.id AS version_id, v.version AS version_number, v.definition, v.presentation
        FROM executions e JOIN workflows w ON w.id = e.workflow_id
        JOIN workflow_versions v ON v.id = e.workflow_version_id
        WHERE e.workspace_id = ${m.workspaceId} AND e.id = ${executionId}`)
    ).rows[0] as Row | undefined;
    if (!r) throw problems.notFound('Execution');
    return {
      ...mapExecutionSummary(r),
      stopReason: (r.stop_reason as 'CANCELLED' | null) ?? null,
      cancelRequestedAt: isoOrNull(toDate(r.cancel_requested_at)),
      deadlineAt: isoOrNull(toDate(r.deadline_at)),
      scheduledFor: isoOrNull(toDate(r.scheduled_for)),
      triggerInput: hasPermission(m.role, 'executions.read_payloads')
        ? (r.trigger_input ?? null)
        : null,
      lastEventSeq: Number(r.event_seq),
      version: {
        id: r.version_id as string,
        version: Number(r.version_number),
        definition: r.definition as Record<string, unknown>,
        presentation: (r.presentation as Record<string, unknown>) ?? {},
      },
    };
  }

  private async assertExecution(workspaceId: string, executionId: string): Promise<Row> {
    const r = (
      await this.database.db.execute(
        sql`SELECT id, status, event_seq FROM executions WHERE workspace_id = ${workspaceId} AND id = ${executionId}`,
      )
    ).rows[0] as Row | undefined;
    if (!r) throw problems.notFound('Execution');
    return r;
  }

  async nodes(m: MembershipContext, executionId: string) {
    await this.assertExecution(m.workspaceId, executionId);
    const canReadPayloads = hasPermission(m.role, 'executions.read_payloads');
    const nodes = (
      await this.database.db
        .execute(sql`SELECT id, node_id, node_type, state, attempt, max_attempts, ready_at, started_at, finished_at,
          next_attempt_at, output, error
        FROM node_executions WHERE execution_id = ${executionId} AND workspace_id = ${m.workspaceId} ORDER BY node_id`)
    ).rows as Row[];
    const attempts = (
      await this.database.db
        .execute(sql`SELECT node_execution_id, attempt, status, worker_id, error_class, error, started_at, finished_at
        FROM node_attempts WHERE execution_id = ${executionId} ORDER BY node_id, attempt`)
    ).rows as Row[];
    const edges = (
      await this.database.db.execute(
        sql`SELECT edge_id, state FROM execution_edges WHERE execution_id = ${executionId} ORDER BY edge_id`,
      )
    ).rows as Row[];
    const byNode = new Map<string, Row[]>();
    for (const a of attempts) {
      const list = byNode.get(a.node_execution_id as string) ?? [];
      list.push(a);
      byNode.set(a.node_execution_id as string, list);
    }
    return {
      items: nodes.map((n) => {
        const { output, truncated } = canReadPayloads
          ? previewOutput(n.output)
          : { output: null, truncated: false };
        const started = toDate(n.started_at);
        const finished = toDate(n.finished_at);
        return {
          id: n.id as string,
          nodeId: n.node_id as string,
          nodeType: n.node_type as string,
          state: n.state as 'PENDING',
          attempt: Number(n.attempt),
          maxAttempts: Number(n.max_attempts),
          readyAt: isoOrNull(toDate(n.ready_at)),
          startedAt: isoOrNull(started),
          finishedAt: isoOrNull(finished),
          nextAttemptAt: isoOrNull(toDate(n.next_attempt_at)),
          durationMs: durationMs(started, finished),
          output,
          outputTruncated: truncated,
          error: mapError(n.error, n.node_id as string),
          attempts: (byNode.get(n.id as string) ?? []).map((a) => {
            const s = toDate(a.started_at)!;
            const f = toDate(a.finished_at);
            return {
              attempt: Number(a.attempt),
              status: a.status as 'RUNNING',
              workerId: a.worker_id as string,
              errorClass: (a.error_class as 'retryable' | null) ?? null,
              error: mapError(a.error, n.node_id as string),
              startedAt: iso(s),
              finishedAt: isoOrNull(f),
              durationMs: durationMs(s, f),
            };
          }),
        };
      }),
      edges: edges.map((e) => ({
        edgeId: e.edge_id as string,
        state: e.state as 'UNRESOLVED' | 'ACTIVE' | 'INACTIVE',
      })),
    };
  }

  async events(workspaceId: string, executionId: string, after: number, limit: number) {
    await this.assertExecution(workspaceId, executionId);
    const rows = await this.eventsAfter(executionId, workspaceId, after, limit + 1);
    const page = rows.slice(0, limit);
    return {
      items: page,
      nextAfter: page.length ? page[page.length - 1]!.seq : after,
      hasMore: rows.length > limit,
    };
  }

  async eventsAfter(executionId: string, workspaceId: string, after: number, limit: number) {
    const rows = (
      await this.database.db
        .execute(sql`SELECT seq, type, node_id, attempt, payload, created_at FROM execution_events
        WHERE execution_id = ${executionId} AND workspace_id = ${workspaceId} AND seq > ${after} ORDER BY seq LIMIT ${limit}`)
    ).rows as Row[];
    return rows.map((r) => ({
      seq: Number(r.seq),
      type: r.type as string,
      nodeId: (r.node_id as string | null) ?? null,
      attempt: r.attempt === null || r.attempt === undefined ? null : Number(r.attempt),
      payload: (r.payload as Record<string, unknown>) ?? {},
      createdAt: iso(toDate(r.created_at)!),
    }));
  }

  /** Smallest retained seq (retention may delete old events) and current status. */
  async streamState(workspaceId: string, executionId: string) {
    const r = (
      await this.database.db
        .execute(sql`SELECT e.status, e.event_seq, (SELECT min(seq) FROM execution_events ev WHERE ev.execution_id = e.id) AS min_seq
        FROM executions e WHERE e.workspace_id = ${workspaceId} AND e.id = ${executionId}`)
    ).rows[0] as Row | undefined;
    if (!r) return null;
    return {
      status: r.status as string,
      lastSeq: Number(r.event_seq),
      minSeq: r.min_seq === null ? null : Number(r.min_seq),
    };
  }

  /** Cancellation per execution-semantics §2/§4. The execution row lock orders us with the engine. */
  async cancel(m: MembershipContext, auth: AuthContext, executionId: string, req: FastifyRequest) {
    const changed = await this.database.transaction(async (tx) => {
      const r = (
        await tx.execute(
          sql`SELECT status, stop_reason FROM executions WHERE workspace_id = ${m.workspaceId} AND id = ${executionId} FOR UPDATE`,
        )
      ).rows[0] as { status: string; stop_reason: string | null } | undefined;
      if (!r) throw problems.notFound('Execution');
      if (TERMINAL.has(r.status))
        throw problems.conflict('execution-finished', 'The execution has already finished.');
      if (r.status === 'CANCELLING') return false;
      if (r.stop_reason !== null) {
        throw problems.conflict(
          'execution-already-stopping',
          `The execution is already stopping (${r.stop_reason}).`,
        );
      }
      if (r.status === 'QUEUED') {
        await tx.execute(sql`UPDATE executions SET status = 'CANCELLED', stop_reason = 'CANCELLED', cancel_requested_at = now(),
            cancel_requested_by = ${auth.userId}, finished_at = now(), last_progress_at = now() WHERE id = ${executionId}`);
        await appendEvent(tx, executionId, m.workspaceId, 'execution.cancel_requested', {
          requestedBy: auth.userId,
        });
        await appendEvent(tx, executionId, m.workspaceId, 'execution.cancelled', {
          status: 'CANCELLED',
        });
      } else {
        await tx.execute(sql`UPDATE executions SET status = 'CANCELLING', stop_reason = 'CANCELLED', cancel_requested_at = now(),
            cancel_requested_by = ${auth.userId}, last_progress_at = now() WHERE id = ${executionId}`);
        await appendEvent(tx, executionId, m.workspaceId, 'execution.cancel_requested', {
          requestedBy: auth.userId,
        });
        await tx.execute(sql`INSERT INTO outbox_events (topic, execution_id, payload)
          VALUES ('execution.cancel', ${executionId}, ${JSON.stringify({ v: 1, type: 'execution.cancel', executionId })}::jsonb)`);
      }
      await this.audit.record(
        {
          workspaceId: m.workspaceId,
          action: 'execution.cancel_requested',
          targetType: 'execution',
          targetId: executionId,
        },
        req,
        tx,
      );
      return true;
    });
    if (changed) await this.redis.publishExecutionEvent(executionId);
    return this.summary(m.workspaceId, executionId);
  }
}

/** Large outputs are returned as a truncated JSON-text preview so responses stay bounded. */
export function previewOutput(output: unknown): { output: unknown; truncated: boolean } {
  if (output === null || output === undefined) return { output: null, truncated: false };
  const text = JSON.stringify(output);
  if (Buffer.byteLength(text, 'utf8') <= OUTPUT_PREVIEW_BYTES) return { output, truncated: false };
  return {
    output: Buffer.from(text, 'utf8').subarray(0, OUTPUT_PREVIEW_BYTES).toString('utf8'),
    truncated: true,
  };
}
