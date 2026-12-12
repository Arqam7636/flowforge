import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../db/database.service.js';
import { WorkflowsService } from '../workflows/workflows.service.js';
import { mapExecutionSummary } from './executions.service.js';

const RANGES = {
  '24h': { interval: '24 hours', step: '1 hour', trunc: 'hour' },
  '7d': { interval: '7 days', step: '1 day', trunc: 'day' },
  '30d': { interval: '30 days', step: '1 day', trunc: 'day' },
} as const;

/** Dashboard statistics computed only from persisted executions (no synthetic data). */
@Injectable()
export class StatsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly workflows: WorkflowsService,
  ) {}

  async overview(workspaceId: string, range: keyof typeof RANGES) {
    const r = RANGES[range];
    const interval = sql.raw(`interval '${r.interval}'`);
    const step = sql.raw(`interval '${r.step}'`);
    const trunc = sql.raw(`'${r.trunc}'`);
    const db = this.database.db;

    const totals = (
      await db.execute(sql`SELECT
          count(*)::int AS total,
          count(*) FILTER (WHERE status = 'SUCCEEDED')::int AS succeeded,
          count(*) FILTER (WHERE status = 'FAILED')::int AS failed,
          count(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled,
          count(*) FILTER (WHERE status = 'TIMED_OUT')::int AS timed_out,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - started_at) * 1000)
            FILTER (WHERE finished_at IS NOT NULL AND started_at IS NOT NULL) AS p50,
          percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - started_at) * 1000)
            FILTER (WHERE finished_at IS NOT NULL AND started_at IS NOT NULL) AS p95,
          avg(extract(epoch FROM finished_at - started_at) * 1000)
            FILTER (WHERE finished_at IS NOT NULL AND started_at IS NOT NULL) AS avg
        FROM executions WHERE workspace_id = ${workspaceId} AND created_at >= now() - ${interval}`)
    ).rows[0] as Record<string, number | string | null>;

    const active = (
      await db.execute(
        sql`SELECT count(*)::int AS n FROM executions WHERE workspace_id = ${workspaceId} AND status IN ('QUEUED', 'RUNNING', 'CANCELLING')`,
      )
    ).rows[0] as { n: number };

    // generate_series yields every bucket, so periods without executions show as zero.
    const series = (
      await db.execute(sql`SELECT b.bucket AS bucket_start,
          count(e.id) FILTER (WHERE e.status = 'SUCCEEDED')::int AS succeeded,
          count(e.id) FILTER (WHERE e.status IN ('FAILED', 'TIMED_OUT'))::int AS failed,
          count(e.id) FILTER (WHERE e.status NOT IN ('SUCCEEDED', 'FAILED', 'TIMED_OUT'))::int AS other
        FROM generate_series(date_trunc(${trunc}, now() - ${interval} + ${step}), date_trunc(${trunc}, now()), ${step}) AS b(bucket)
        LEFT JOIN executions e ON e.workspace_id = ${workspaceId}
          AND e.created_at >= b.bucket AND e.created_at < b.bucket + ${step}
        GROUP BY b.bucket ORDER BY b.bucket`)
    ).rows as Array<{
      bucket_start: Date | string;
      succeeded: number;
      failed: number;
      other: number;
    }>;

    const recent = (
      await db.execute(sql`SELECT e.id, e.workflow_id, w.name AS workflow_name, e.workflow_version, e.status, e.trigger_type,
          e.rerun_of_execution_id, e.created_at, e.started_at, e.finished_at, e.error
        FROM executions e JOIN workflows w ON w.id = e.workflow_id
        WHERE e.workspace_id = ${workspaceId} ORDER BY e.created_at DESC, e.id DESC LIMIT 8`)
    ).rows as Record<string, unknown>[];

    const finished =
      Number(totals.succeeded) +
      Number(totals.failed) +
      Number(totals.cancelled) +
      Number(totals.timed_out);
    const num = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v)));
    return {
      range,
      generatedAt: new Date().toISOString(),
      totals: {
        total: Number(totals.total),
        succeeded: Number(totals.succeeded),
        failed: Number(totals.failed),
        cancelled: Number(totals.cancelled),
        timedOut: Number(totals.timed_out),
        active: active.n,
      },
      successRate: finished > 0 ? Number(totals.succeeded) / finished : null,
      durationMs: { p50: num(totals.p50), p95: num(totals.p95), avg: num(totals.avg) },
      timeseries: series.map((s) => ({
        bucketStart: new Date(s.bucket_start).toISOString(),
        succeeded: s.succeeded,
        failed: s.failed,
        other: s.other,
      })),
      recentExecutions: recent.map(mapExecutionSummary),
      recentWorkflows: await this.workflows.recent(workspaceId, 6),
    };
  }
}
