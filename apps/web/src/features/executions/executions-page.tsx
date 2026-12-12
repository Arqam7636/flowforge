import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { Activity, Filter, RotateCcw, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { ExecutionStatusBadge } from '@/components/status/status-badge';
import {
  EXECUTION_STATUS_META,
  isExecutionActive,
  type ExecutionStatus,
} from '@/components/status/status-meta';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/switch';
import { Input, NativeSelect } from '@/components/ui/input';
import { PageBody, PageHeader, Panel } from '@/components/ui/page';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { EmptyState, ErrorState, LoadingRows } from '@/components/ui/states';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { api, unwrap } from '@/lib/api';
import { formatDateTime, formatDuration, formatRelative, shortId } from '@/lib/format';
import { qk } from '@/lib/query-keys';
import { useDebounced } from '@/lib/use-debounced';
import { dayBound } from './filters';

const STATUSES = Object.keys(EXECUTION_STATUS_META) as ExecutionStatus[];
type TriggerType = 'manual' | 'webhook' | 'schedule';

export function ExecutionsPage() {
  const { workspaceId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get('q') ?? '');
  const debounced = useDebounced(search.trim(), 300);
  const statusParam = params.get('status') ?? '';
  const statuses = useMemo(
    () =>
      statusParam
        .split(',')
        .filter((s): s is ExecutionStatus => STATUSES.includes(s as ExecutionStatus)),
    [statusParam],
  );
  const trigger = (
    ['manual', 'webhook', 'schedule'].includes(params.get('trigger') ?? '')
      ? params.get('trigger')
      : ''
  ) as TriggerType | '';
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const workflowId = params.get('workflowId') ?? undefined;

  const setParam = (key: string, value: string | null) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (value) n.set(key, value);
        else n.delete(key);
        return n;
      },
      { replace: true },
    );

  const filters = useMemo(
    () => ({
      workflowId,
      status: statuses.length ? statuses : undefined,
      triggerType: trigger || undefined,
      from: dayBound(from, false),
      to: dayBound(to, true),
      search: debounced || undefined,
    }),
    [workflowId, statuses, trigger, from, to, debounced],
  );

  const list = useInfiniteQuery({
    queryKey: qk.executionList(workspaceId, filters),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/executions', {
          params: { path: { workspaceId }, query: { ...filters, cursor: pageParam, limit: 50 } },
          signal,
        }),
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
    refetchInterval: (q) =>
      q.state.data?.pages[0]?.items.some((e) => isExecutionActive(e.status)) ? 3000 : false,
  });

  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const filtered =
    statuses.length > 0 || !!trigger || !!from || !!to || !!debounced || !!workflowId;

  const toggleStatus = (s: ExecutionStatus, on: boolean) => {
    const next = on ? [...statuses, s] : statuses.filter((x) => x !== s);
    setParam('status', next.length ? next.join(',') : null);
  };

  return (
    <>
      <PageHeader
        title="Executions"
        description="Every run of every published workflow in this workspace, newest first."
      >
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full max-w-xs">
            <Search
              aria-hidden
              className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              aria-label="Search executions"
              placeholder="Execution id or workflow name"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-8"
            />
          </div>
          <Popover>
            <PopoverTrigger asChild>
              <Button size="sm">
                <Filter /> Status{statuses.length ? ` (${statuses.length})` : ''}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-56">
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-1 text-xs text-muted-foreground">
                  Show executions that are
                </legend>
                {STATUSES.map((s) => (
                  <label key={s} className="flex items-center gap-2 text-[13px]">
                    <Checkbox
                      checked={statuses.includes(s)}
                      onCheckedChange={(v) => toggleStatus(s, v === true)}
                    />
                    {EXECUTION_STATUS_META[s].label}
                  </label>
                ))}
              </fieldset>
            </PopoverContent>
          </Popover>
          <NativeSelect
            aria-label="Trigger type"
            className="h-7 w-auto text-xs"
            value={trigger}
            onChange={(e) => setParam('trigger', e.target.value || null)}
          >
            <option value="">Any trigger</option>
            <option value="manual">Manual</option>
            <option value="webhook">Webhook</option>
            <option value="schedule">Schedule</option>
          </NativeSelect>
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            From
            <Input
              type="date"
              className="h-7 w-36 text-xs"
              value={from}
              max={to || undefined}
              onChange={(e) => setParam('from', e.target.value || null)}
            />
          </label>
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            To
            <Input
              type="date"
              className="h-7 w-36 text-xs"
              value={to}
              min={from || undefined}
              onChange={(e) => setParam('to', e.target.value || null)}
            />
          </label>
          {filtered ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setSearch('');
                setParams({}, { replace: true });
              }}
            >
              <RotateCcw /> Clear filters
            </Button>
          ) : null}
        </div>
      </PageHeader>
      <PageBody>
        <Panel>
          {list.isPending ? (
            <LoadingRows rows={8} label="Loading executions" />
          ) : list.isError ? (
            <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          ) : items.length === 0 ? (
            filtered ? (
              <EmptyState
                icon={<Search />}
                title="No executions match these filters"
                action={
                  <Button
                    size="sm"
                    onClick={() => {
                      setSearch('');
                      setParams({}, { replace: true });
                    }}
                  >
                    Clear filters
                  </Button>
                }
              />
            ) : (
              <EmptyState
                icon={<Activity />}
                title="No executions yet"
                description="Publish a workflow and run it, or wait for a webhook or schedule to trigger it."
                action={
                  <Button asChild size="sm">
                    <Link to={`/w/${workspaceId}/workflows`}>Go to workflows</Link>
                  </Button>
                }
              />
            )
          ) : (
            <>
              <Table aria-busy={list.isFetching}>
                <THead>
                  <tr>
                    <TH>Status</TH>
                    <TH>Execution</TH>
                    <TH>Workflow</TH>
                    <TH>Trigger</TH>
                    <TH>Started</TH>
                    <TH className="text-right">Duration</TH>
                  </tr>
                </THead>
                <tbody>
                  {items.map((e) => (
                    <TR key={e.id}>
                      <TD>
                        <ExecutionStatusBadge status={e.status} />
                      </TD>
                      <TD>
                        <Link
                          to={`/w/${workspaceId}/executions/${e.id}`}
                          className="font-mono text-xs text-accent hover:underline"
                          title={e.id}
                        >
                          {shortId(e.id)}
                        </Link>
                        {e.rerunOfExecutionId ? (
                          <span className="ml-1.5 text-xs text-muted-foreground">re-run</span>
                        ) : null}
                      </TD>
                      <TD className="max-w-xs truncate">
                        {e.workflowName}{' '}
                        <span className="text-xs text-muted-foreground">v{e.workflowVersion}</span>
                      </TD>
                      <TD className="capitalize text-muted-foreground">{e.triggerType}</TD>
                      <TD className="whitespace-nowrap">
                        <span>{formatRelative(e.createdAt)}</span>
                        <span className="block text-xs text-muted-foreground">
                          {formatDateTime(e.createdAt)}
                        </span>
                      </TD>
                      <TD className="text-right tabular text-muted-foreground">
                        {formatDuration(e.durationMs)}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
              {list.hasNextPage ? (
                <div className="border-t border-border p-2 text-center">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void list.fetchNextPage()}
                    disabled={list.isFetchingNextPage}
                  >
                    {list.isFetchingNextPage ? 'Loading…' : 'Load older executions'}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </Panel>
      </PageBody>
    </>
  );
}
