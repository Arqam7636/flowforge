import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock } from 'lucide-react';
import { Link, useParams } from 'react-router';
import { toast } from 'sonner';
import { PageBody, PageHeader, Panel } from '@/components/ui/page';
import { Switch } from '@/components/ui/switch';
import { EmptyState, ErrorState, LoadingRows } from '@/components/ui/states';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { useCan } from '@/features/auth/session';
import { api, errorMessage, unwrap, type Schemas } from '@/lib/api';
import { formatDateTime, formatRelative, shortId } from '@/lib/format';
import { qk } from '@/lib/query-keys';

export function SchedulesPage() {
  const { workspaceId = '' } = useParams();
  const canManage = useCan(workspaceId, 'schedules.manage');
  const qc = useQueryClient();
  const list = useQuery({
    queryKey: qk.schedules(workspaceId),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/schedules', {
          params: { path: { workspaceId } },
          signal,
        }),
      ),
    refetchInterval: 30_000,
  });
  const toggle = useMutation({
    mutationFn: ({ s, enabled }: { s: Schemas['Schedule']; enabled: boolean }) =>
      unwrap(
        api.PATCH('/workspaces/{workspaceId}/schedules/{scheduleId}', {
          params: { path: { workspaceId, scheduleId: s.id } },
          body: { enabled },
        }),
      ),
    onMutate: async ({ s, enabled }) => {
      await qc.cancelQueries({ queryKey: qk.schedules(workspaceId) });
      const prev = qc.getQueryData<Schemas['ScheduleList']>(qk.schedules(workspaceId));
      qc.setQueryData<Schemas['ScheduleList']>(qk.schedules(workspaceId), (old) =>
        old ? { items: old.items.map((x) => (x.id === s.id ? { ...x, enabled } : x)) } : old,
      );
      return { prev };
    },
    onError: (err, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(qk.schedules(workspaceId), ctx.prev);
      toast.error(errorMessage(err));
    },
    onSuccess: (s) =>
      toast.success(`${s.workflowName}: schedule ${s.enabled ? 'enabled' : 'paused'}`),
    onSettled: () => void qc.invalidateQueries({ queryKey: qk.schedules(workspaceId) }),
  });

  return (
    <>
      <PageHeader
        title="Schedules"
        description="Created when you publish a workflow with a schedule trigger. Times are evaluated in each schedule's timezone."
      />
      <PageBody>
        <Panel>
          {list.isPending ? (
            <LoadingRows rows={4} />
          ) : list.isError ? (
            <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          ) : list.data.items.length === 0 ? (
            <EmptyState
              icon={<CalendarClock />}
              title="No schedules"
              description="Add a Schedule Trigger to a workflow and publish it to create one."
              action={
                <Link
                  className="text-[13px] text-accent hover:underline"
                  to={`/w/${workspaceId}/workflows`}
                >
                  Go to workflows
                </Link>
              }
            />
          ) : (
            <Table>
              <THead>
                <tr>
                  <TH>Workflow</TH>
                  <TH>Cron</TH>
                  <TH>Timezone</TH>
                  <TH>Next run</TH>
                  <TH>Last run</TH>
                  <TH>Enabled</TH>
                </tr>
              </THead>
              <tbody>
                {list.data.items.map((s) => (
                  <TR key={s.id}>
                    <TD>
                      <Link
                        to={`/w/${workspaceId}/workflows/${s.workflowId}`}
                        className="font-medium hover:underline"
                      >
                        {s.workflowName}
                      </Link>
                      {s.lastError ? <p className="text-xs text-danger">{s.lastError}</p> : null}
                    </TD>
                    <TD className="font-mono text-xs">{s.cronExpression}</TD>
                    <TD className="text-muted-foreground">
                      {s.timezone}
                      <span className="block text-xs">
                        {s.missedRunPolicy === 'skip' ? 'skips missed runs' : 'catches up once'}
                      </span>
                    </TD>
                    <TD title={formatDateTime(s.nextFireAt)}>
                      {!s.enabled ? (
                        <span className="text-muted-foreground">Paused</span>
                      ) : s.nextFireAt ? (
                        formatRelative(s.nextFireAt)
                      ) : (
                        <span className="text-muted-foreground">Being planned…</span>
                      )}
                    </TD>
                    <TD className="text-muted-foreground" title={formatDateTime(s.lastFireAt)}>
                      {s.lastFireAt ? formatRelative(s.lastFireAt) : 'Never'}
                      {s.lastExecutionId ? (
                        <Link
                          to={`/w/${workspaceId}/executions/${s.lastExecutionId}`}
                          className="ml-1.5 font-mono text-xs text-accent hover:underline"
                        >
                          {shortId(s.lastExecutionId)}
                        </Link>
                      ) : null}
                    </TD>
                    <TD>
                      <Switch
                        aria-label={`Schedule for ${s.workflowName} enabled`}
                        checked={s.enabled}
                        disabled={!canManage}
                        onCheckedChange={(enabled) => toggle.mutate({ s, enabled })}
                      />
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </Panel>
      </PageBody>
    </>
  );
}
