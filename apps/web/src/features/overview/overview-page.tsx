import { useQuery } from '@tanstack/react-query';
import { Activity, Plus, Workflow } from 'lucide-react';
import { lazy, Suspense, useState } from 'react';
import { Link, useParams } from 'react-router';
import { ExecutionStatusBadge } from '@/components/status/status-badge';
import { Button } from '@/components/ui/button';
import { PageBody, PageHeader, Panel } from '@/components/ui/page';
import { Segmented } from '@/components/ui/segmented';
import { EmptyState, ErrorState, LoadingRows, Skeleton } from '@/components/ui/states';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { useCan, useMembership } from '@/features/auth/session';
import { api, unwrap } from '@/lib/api';
import {
  formatDateTime,
  formatDuration,
  formatNumber,
  formatPercent,
  formatRelative,
  shortId,
} from '@/lib/format';
import { qk } from '@/lib/query-keys';
import { cn } from '@/lib/utils';
// Recharts is large; load it after the figures so the page is useful immediately.
const ExecutionsChart = lazy(async () => ({
  default: (await import('./executions-chart')).ExecutionsChart,
}));

type Range = '24h' | '7d' | '30d';
const TONE_TEXT = {
  success: 'text-success',
  danger: 'text-danger',
  accent: 'text-accent',
} as const;
const RANGE_LABEL: Record<Range, string> = {
  '24h': 'last 24 hours',
  '7d': 'last 7 days',
  '30d': 'last 30 days',
};

function Figure({
  label,
  value,
  detail,
  tone,
}: {
  label: string;
  value: string;
  detail?: string;
  tone?: 'success' | 'danger' | 'accent';
}) {
  return (
    <div className="min-w-0 px-4 py-3 first:pl-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          'mt-0.5 text-[22px] font-semibold tabular tracking-[-0.02em]',
          tone && TONE_TEXT[tone],
        )}
      >
        {value}
      </dd>
      {detail ? <dd className="text-xs text-muted-foreground">{detail}</dd> : null}
    </div>
  );
}

export function OverviewPage() {
  const { workspaceId = '' } = useParams();
  const membership = useMembership(workspaceId);
  const canWrite = useCan(workspaceId, 'workflows.write');
  const [range, setRange] = useState<Range>('7d');
  const stats = useQuery({
    queryKey: qk.overview(workspaceId, range),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/stats/overview', {
          params: { path: { workspaceId }, query: { range } },
          signal,
        }),
      ),
    refetchInterval: (q) => (q.state.data && q.state.data.totals.active > 0 ? 5000 : 30_000),
  });

  const data = stats.data;
  const empty = data && data.totals.total === 0 && data.recentWorkflows.length === 0;

  return (
    <>
      <PageHeader
        title="Overview"
        description={membership ? `${membership.name} · ${RANGE_LABEL[range]}` : undefined}
        actions={
          <Segmented
            label="Time range"
            value={range}
            onChange={setRange}
            options={[
              { value: '24h', label: '24 h' },
              { value: '7d', label: '7 d' },
              { value: '30d', label: '30 d' },
            ]}
          />
        }
      />
      <PageBody className="flex flex-col gap-5">
        {stats.isError ? (
          <ErrorState error={stats.error} onRetry={() => void stats.refetch()} />
        ) : !data ? (
          <div className="flex flex-col gap-4">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-60 w-full" />
          </div>
        ) : empty ? (
          <Panel>
            <EmptyState
              icon={<Workflow />}
              title="No workflows yet"
              description="Create a workflow, publish it and run it. This page then shows real execution history for the workspace."
              action={
                canWrite ? (
                  <Button asChild variant="primary">
                    <Link to={`/w/${workspaceId}/workflows?create=1`}>
                      <Plus /> Create workflow
                    </Link>
                  </Button>
                ) : undefined
              }
            />
          </Panel>
        ) : (
          <>
            <dl className="grid grid-cols-2 divide-border border-b border-border pb-3 sm:grid-cols-3 lg:grid-cols-6 lg:divide-x">
              <Figure
                label="Executions"
                value={formatNumber(data.totals.total)}
                detail={RANGE_LABEL[range]}
              />
              <Figure
                label="Succeeded"
                value={formatNumber(data.totals.succeeded)}
                tone="success"
              />
              <Figure
                label="Failed or timed out"
                value={formatNumber(data.totals.failed + data.totals.timedOut)}
                tone={data.totals.failed + data.totals.timedOut > 0 ? 'danger' : undefined}
                detail={data.totals.cancelled ? `${data.totals.cancelled} cancelled` : undefined}
              />
              <Figure
                label="Active now"
                value={formatNumber(data.totals.active)}
                tone={data.totals.active ? 'accent' : undefined}
                detail="queued or running"
              />
              <Figure
                label="Success rate"
                value={formatPercent(data.successRate)}
                detail="of finished executions"
              />
              <Figure
                label="Duration p50 / p95"
                value={formatDuration(data.durationMs.p50)}
                detail={`p95 ${formatDuration(data.durationMs.p95)} · avg ${formatDuration(data.durationMs.avg)}`}
              />
            </dl>
            <Panel title="Executions over time" bodyClassName="p-4">
              {data.totals.total === 0 ? (
                <p className="py-10 text-center text-[13px] text-muted-foreground">
                  No executions in this period.
                </p>
              ) : (
                <Suspense fallback={<Skeleton className="h-56 w-full" />}>
                  <ExecutionsChart data={data.timeseries} range={range} />
                </Suspense>
              )}
            </Panel>
            <div className="grid gap-5 xl:grid-cols-[3fr_2fr]">
              <Panel
                title="Recent executions"
                actions={
                  <Link
                    to={`/w/${workspaceId}/executions`}
                    className="text-xs text-accent hover:underline"
                  >
                    All executions
                  </Link>
                }
              >
                {data.recentExecutions.length === 0 ? (
                  <EmptyState icon={<Activity />} title="Nothing has run yet" className="py-8" />
                ) : (
                  <Table>
                    <THead>
                      <tr>
                        <TH>Status</TH>
                        <TH>Workflow</TH>
                        <TH>Execution</TH>
                        <TH className="text-right">Duration</TH>
                        <TH className="text-right">Started</TH>
                      </tr>
                    </THead>
                    <tbody>
                      {data.recentExecutions.map((e) => (
                        <TR key={e.id}>
                          <TD>
                            <ExecutionStatusBadge status={e.status} />
                          </TD>
                          <TD className="max-w-48 truncate">{e.workflowName}</TD>
                          <TD>
                            <Link
                              to={`/w/${workspaceId}/executions/${e.id}`}
                              className="font-mono text-xs text-accent hover:underline"
                            >
                              {shortId(e.id)}
                            </Link>
                          </TD>
                          <TD className="text-right tabular text-muted-foreground">
                            {formatDuration(e.durationMs)}
                          </TD>
                          <TD
                            className="text-right text-muted-foreground"
                            title={formatDateTime(e.createdAt)}
                          >
                            {formatRelative(e.createdAt)}
                          </TD>
                        </TR>
                      ))}
                    </tbody>
                  </Table>
                )}
              </Panel>
              <Panel
                title="Recently modified workflows"
                actions={
                  <Link
                    to={`/w/${workspaceId}/workflows`}
                    className="text-xs text-accent hover:underline"
                  >
                    All workflows
                  </Link>
                }
              >
                {data.recentWorkflows.length === 0 ? (
                  <LoadingRows rows={0} />
                ) : (
                  <ul className="divide-y divide-border">
                    {data.recentWorkflows.map((w) => (
                      <li key={w.id} className="flex items-center gap-3 px-4 py-2 text-[13px]">
                        <Link
                          to={`/w/${workspaceId}/workflows/${w.id}`}
                          className="min-w-0 flex-1 truncate font-medium hover:underline"
                        >
                          {w.name}
                        </Link>
                        <span className="text-xs text-muted-foreground">
                          {w.latestVersion ? `v${w.latestVersion}` : 'unpublished'}
                        </span>
                        {w.lastExecution ? (
                          <ExecutionStatusBadge status={w.lastExecution.status} compact />
                        ) : null}
                        <span
                          className="w-24 text-right text-xs text-muted-foreground"
                          title={formatDateTime(w.updatedAt)}
                        >
                          {formatRelative(w.updatedAt)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </Panel>
            </div>
            <p className="text-xs text-muted-foreground">
              Computed from executions stored in this workspace · updated{' '}
              {formatRelative(data.generatedAt)}
            </p>
          </>
        )}
      </PageBody>
    </>
  );
}
