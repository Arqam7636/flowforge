import { context, propagation } from '@opentelemetry/api';
import { sql } from 'drizzle-orm';
import type { Executor } from '../db/database.service.js';

export interface NewExecution {
  workspaceId: string;
  workflowId: string;
  workflowVersionId: string;
  workflowVersion: number;
  triggerType: 'manual' | 'webhook' | 'schedule';
  triggerInput: unknown;
  createdBy: string | null;
  rerunOfExecutionId?: string | null;
  queueWaitSeconds: number;
}

/** W3C traceparent of the active span, propagated through the outbox to the engine. */
export function currentTraceparent(): string | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  const tp = carrier.traceparent;
  return tp && /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(tp) ? tp : undefined;
}

/**
 * Inserts a QUEUED execution, its first event (seq 1) and the `execution.start` outbox row in the
 * caller's transaction (execution-semantics §4). Nothing here talks to Redis: if the process dies
 * after commit, the outbox relay and reconciler still start the execution.
 */
export async function insertQueuedExecution(tx: Executor, e: NewExecution): Promise<string> {
  const traceparent = currentTraceparent();
  const inserted = await tx.execute(sql`
    INSERT INTO executions (workspace_id, workflow_id, workflow_version_id, workflow_version, status, trigger_type,
                            trigger_input, rerun_of_execution_id, created_by, queue_expires_at, event_seq, trace_parent)
    VALUES (${e.workspaceId}, ${e.workflowId}, ${e.workflowVersionId}, ${e.workflowVersion}, 'QUEUED', ${e.triggerType},
            ${JSON.stringify(e.triggerInput)}::jsonb, ${e.rerunOfExecutionId ?? null}, ${e.createdBy},
            now() + make_interval(secs => ${e.queueWaitSeconds}), 1, ${traceparent ?? null})
    RETURNING id`);
  const id = inserted.rows[0]!.id as string;
  await tx.execute(sql`
    INSERT INTO execution_events (execution_id, seq, workspace_id, type, payload)
    VALUES (${id}, 1, ${e.workspaceId}, 'execution.queued',
            ${JSON.stringify({ status: 'QUEUED', triggerType: e.triggerType, workflowVersion: e.workflowVersion })}::jsonb)`);
  const payload: Record<string, unknown> = { v: 1, type: 'execution.start', executionId: id };
  if (traceparent) payload.traceparent = traceparent;
  await tx.execute(sql`
    INSERT INTO outbox_events (topic, execution_id, payload)
    VALUES ('execution.start', ${id}, ${JSON.stringify(payload)}::jsonb)`);
  return id;
}

/** Appends an event while the execution row is locked by the caller (seq stays gap-free). */
export async function appendEvent(
  tx: Executor,
  executionId: string,
  workspaceId: string,
  type: string,
  payload: Record<string, unknown>,
): Promise<number> {
  const res = await tx.execute(sql`
    UPDATE executions SET event_seq = event_seq + 1 WHERE id = ${executionId} RETURNING event_seq`);
  const seq = Number(res.rows[0]!.event_seq);
  await tx.execute(sql`
    INSERT INTO execution_events (execution_id, seq, workspace_id, type, payload)
    VALUES (${executionId}, ${seq}, ${workspaceId}, ${type}, ${JSON.stringify(payload)}::jsonb)`);
  return seq;
}
