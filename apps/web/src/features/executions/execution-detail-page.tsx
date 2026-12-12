import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Ban, CircleHelp, Radio, RotateCw, WifiOff } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import type { WorkflowDefinition, WorkflowPresentation } from '@flowforge/workflow-schema';
import { ErrorBoundary } from '@/app/route-error';
import { ExecutionStatusBadge, NodeStateBadge } from '@/components/status/status-badge';
import {
  EXECUTION_STATUS_META,
  isExecutionActive,
  NODE_STATE_META,
  TERMINAL_NODE,
} from '@/components/status/status-meta';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm';
import { Dialog, SheetContent } from '@/components/ui/dialog';
import { JsonView } from '@/components/ui/json-view';
import { PageBody, Panel } from '@/components/ui/page';
import { ErrorState, LoadingRows, Spinner } from '@/components/ui/states';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { useCan } from '@/features/auth/session';
import { ReadOnlyGraph } from '@/features/editor/canvas/readonly-graph';
import type { NodeRuntime } from '@/features/editor/model/types';
import { api, ApiError, errorMessage, unwrap, type Schemas } from '@/lib/api';
import {
  durationBetween,
  formatDateTime,
  formatDuration,
  formatRelative,
  shortId,
} from '@/lib/format';
import { qk } from '@/lib/query-keys';
import { cn } from '@/lib/utils';
import { computeEdgeStates } from './edge-states';
import type { ConnectionStatus, ExecutionEvent } from './stream-reducer';
import { useExecutionStream } from './use-execution-stream';

type NodeExecution = Schemas['NodeExecution'];

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function ConnectionIndicator({ status }: { status: ConnectionStatus }) {
  const map: Record<ConnectionStatus, { label: string; className: string; icon: typeof Radio }> = {
    idle: { label: 'Not connected', className: 'text-muted-foreground', icon: Radio },
    connecting: { label: 'Connecting…', className: 'text-muted-foreground', icon: Radio },
    live: { label: 'Live', className: 'text-success', icon: Radio },
    reconnecting: { label: 'Reconnecting…', className: 'text-warning', icon: WifiOff },
    ended: { label: 'Complete', className: 'text-muted-foreground', icon: Radio },
    error: { label: 'Updates unavailable', className: 'text-danger', icon: WifiOff },
  };
  const m = map[status];
  const Icon = m.icon;
  return (
    <span className={cn('inline-flex items-center gap-1 text-xs', m.className)} role="status">
      <Icon className={cn('size-3.5', status === 'live' && 'animate-pulse')} aria-hidden />{' '}
      {m.label}
    </span>
  );
}

const EVENT_LABEL: Record<string, string> = {
  'execution.queued': 'Queued',
  'execution.started': 'Started',
  'execution.cancel_requested': 'Cancellation requested',
  'execution.stopping': 'Stopping',
  'execution.succeeded': 'Execution succeeded',
  'execution.failed': 'Execution failed',
  'execution.cancelled': 'Execution cancelled',
  'execution.timed_out': 'Execution timed out',
  'node.ready': 'Ready',
  'node.started': 'Started',
  'node.succeeded': 'Succeeded',
  'node.failed': 'Failed',
  'node.retry_scheduled': 'Retry scheduled',
  'node.waiting': 'Waiting',
  'node.skipped': 'Skipped',
  'node.cancelled': 'Cancelled',
  'node.timed_out': 'Timed out',
  'node.outcome_unknown': 'Outcome unknown',
  'node.log': 'Log',
  'recovery.redispatched': 'Re-dispatched by recovery',
  'recovery.lease_expired': 'Worker lease expired; recovered',
};

function eventDetail(e: ExecutionEvent): string | null {
  const p = e.payload as Record<string, unknown>;
  const err = p.error as { message?: string } | undefined;
  if (err?.message) return err.message;
  if (typeof p.message === 'string') return p.message;
  if (typeof p.nextAttemptAt === 'string') return `next attempt ${formatDateTime(p.nextAttemptAt)}`;
  if (typeof p.reason === 'string') return p.reason;
  return null;
}

function Timeline({
  events,
  onSelectNode,
}: {
  events: ExecutionEvent[];
  onSelectNode: (id: string) => void;
}) {
  if (events.length === 0)
    return (
      <p className="px-4 py-6 text-center text-[13px] text-muted-foreground">No events yet.</p>
    );
  return (
    <ol className="divide-y divide-border" aria-label="Execution timeline">
      {events.map((e) => {
        const detail = eventDetail(e);
        return (
          <li key={e.seq} className="flex gap-3 px-4 py-1.5 text-[13px]">
            <time
              dateTime={e.createdAt}
              className="w-[68px] shrink-0 pt-px font-mono text-[11px] text-muted-foreground"
              title={formatDateTime(e.createdAt)}
            >
              {new Date(e.createdAt).toLocaleTimeString(undefined, { hour12: false })}
            </time>
            <div className="min-w-0 flex-1">
              <span className={cn(e.type.startsWith('execution') && 'font-medium')}>
                {EVENT_LABEL[e.type] ?? e.type}
              </span>
              {e.nodeId ? (
                <>
                  {' · '}
                  <button
                    className="font-mono text-xs text-accent hover:underline"
                    onClick={() => onSelectNode(e.nodeId!)}
                  >
                    {e.nodeId}
                  </button>
                </>
              ) : null}
              {e.attempt && e.attempt > 1 ? (
                <span className="text-muted-foreground"> · attempt {e.attempt}</span>
              ) : null}
              {detail ? (
                <p className="truncate text-xs text-muted-foreground" title={detail}>
                  {detail}
                </p>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function NodeDrawer({
  node,
  open,
  onOpenChange,
  canReadPayloads,
}: {
  node: NodeExecution | null;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  canReadPayloads: boolean;
}) {
  if (!node) return null;
  const meta = NODE_STATE_META[node.state];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SheetContent title={node.nodeId} description={`${node.nodeType} · ${meta.label}`}>
        <div className="flex flex-col gap-5 text-[13px]">
          <section className="flex flex-col gap-2">
            <NodeStateBadge state={node.state} className="self-start" />
            <p
              className={cn(
                'text-muted-foreground',
                node.state === 'OUTCOME_UNKNOWN' &&
                  'rounded-sm bg-unknown-soft px-3 py-2 text-unknown',
              )}
            >
              {node.state === 'OUTCOME_UNKNOWN' ? (
                <CircleHelp className="mr-1 inline size-4 align-text-bottom" aria-hidden />
              ) : null}
              {meta.description}
            </p>
            <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-1">
              <dt className="text-muted-foreground">Attempts</dt>
              <dd className="tabular">
                {node.attempt} of {node.maxAttempts}
              </dd>
              <dt className="text-muted-foreground">Started</dt>
              <dd>{formatDateTime(node.startedAt)}</dd>
              <dt className="text-muted-foreground">Finished</dt>
              <dd>{formatDateTime(node.finishedAt)}</dd>
              <dt className="text-muted-foreground">Duration</dt>
              <dd className="tabular">{formatDuration(node.durationMs)}</dd>
              {node.nextAttemptAt ? (
                <>
                  <dt className="text-muted-foreground">
                    {node.state === 'WAITING' ? 'Resumes' : 'Next attempt'}
                  </dt>
                  <dd>
                    {formatDateTime(node.nextAttemptAt)} ({formatRelative(node.nextAttemptAt)})
                  </dd>
                </>
              ) : null}
            </dl>
          </section>
          {node.error ? (
            <section>
              <h3 className="mb-1 font-semibold">Error</h3>
              <div className="rounded-sm border border-danger/30 bg-danger-soft px-3 py-2 text-danger">
                <p className="font-mono text-xs">{node.error.code}</p>
                <p>{node.error.message}</p>
              </div>
            </section>
          ) : null}
          <section>
            <h3 className="mb-1 font-semibold">Output</h3>
            {!canReadPayloads ? (
              <p className="text-muted-foreground">Your role cannot view execution payloads.</p>
            ) : (
              <>
                <JsonView
                  value={node.output}
                  emptyLabel={
                    TERMINAL_NODE.has(node.state)
                      ? 'This node produced no output.'
                      : 'No output yet.'
                  }
                  maxHeight="max-h-96"
                />
                {node.outputTruncated ? (
                  <p className="mt-1 text-xs text-muted-foreground">
                    Output truncated for display. Large values are capped by the server.
                  </p>
                ) : null}
              </>
            )}
          </section>
          {node.attempts.length > 0 ? (
            <section>
              <h3 className="mb-1 font-semibold">Attempts</h3>
              <Table>
                <THead>
                  <tr>
                    <TH>#</TH>
                    <TH>Result</TH>
                    <TH>Error</TH>
                    <TH className="text-right">Duration</TH>
                  </tr>
                </THead>
                <tbody>
                  {node.attempts.map((a) => (
                    <TR key={a.attempt}>
                      <TD className="tabular">{a.attempt}</TD>
                      <TD>
                        <span className="text-xs">{a.status.replace('_', ' ').toLowerCase()}</span>
                        {a.errorClass ? (
                          <span className="block text-[11px] text-muted-foreground">
                            {a.errorClass}
                          </span>
                        ) : null}
                      </TD>
                      <TD
                        className="max-w-48 truncate text-xs text-muted-foreground"
                        title={a.error?.message}
                      >
                        {a.error?.message ?? '—'}
                      </TD>
                      <TD className="text-right tabular text-xs text-muted-foreground">
                        {formatDuration(a.durationMs)}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </section>
          ) : null}
        </div>
      </SheetContent>
    </Dialog>
  );
}

export function ExecutionDetailPage() {
  const { workspaceId = '', executionId = '' } = useParams();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const canCancel = useCan(workspaceId, 'executions.cancel');
  const canRun = useCan(workspaceId, 'executions.run');
  const canReadPayloads = useCan(workspaceId, 'executions.read_payloads');
  const [selected, setSelected] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | 'cancel' | 'rerun'>(null);

  const detail = useQuery({
    queryKey: qk.execution(workspaceId, executionId),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/executions/{executionId}', {
          params: { path: { workspaceId, executionId } },
          signal,
        }),
      ),
  });
  const nodes = useQuery({
    queryKey: qk.executionNodes(workspaceId, executionId),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/executions/{executionId}/nodes', {
          params: { path: { workspaceId, executionId } },
          signal,
        }),
      ),
    enabled: detail.isSuccess,
  });

  const status = detail.data?.status;
  const active = status ? isExecutionActive(status) : false;
  const stream = useExecutionStream(workspaceId, executionId, detail.isSuccess && active);
  const now = useNow(active);

  const nodeById = useMemo(
    () => new Map((nodes.data?.items ?? []).map((n) => [n.nodeId, n])),
    [nodes.data],
  );

  const runtime = useMemo(() => {
    const out: Record<string, NodeRuntime> = {};
    for (const n of nodes.data?.items ?? []) {
      const live = stream.nodeStates[n.nodeId];
      const state = live?.state ?? n.state;
      out[n.nodeId] = {
        state,
        attempt: live?.attempt ?? n.attempt,
        maxAttempts: n.maxAttempts,
        durationMs:
          n.durationMs ?? (state === 'RUNNING' ? durationBetween(n.startedAt, null, now) : null),
        nextAttemptAt: n.nextAttemptAt,
      };
    }
    return out;
  }, [nodes.data, stream.nodeStates, now]);

  const edgeStates = useMemo(() => {
    if (!detail.data) return {};
    const info: Record<string, { state: Schemas['NodeState']; output?: unknown }> = {};
    for (const [id, r] of Object.entries(runtime))
      info[id] = { state: r.state, output: nodeById.get(id)?.output };
    const durable = Object.fromEntries((nodes.data?.edges ?? []).map((e) => [e.edgeId, e.state]));
    return computeEdgeStates(
      detail.data.version.definition as unknown as WorkflowDefinition,
      info,
      durable,
    );
  }, [detail.data, runtime, nodeById, nodes.data]);

  const cancel = useMutation({
    mutationFn: () =>
      unwrap(
        api.POST('/workspaces/{workspaceId}/executions/{executionId}/cancel', {
          params: { path: { workspaceId, executionId } },
        }),
      ),
    onSuccess: (summary) => {
      qc.setQueryData(
        qk.execution(workspaceId, executionId),
        (old: Schemas['ExecutionDetail'] | undefined) =>
          old ? { ...old, status: summary.status } : old,
      );
      void qc.invalidateQueries({ queryKey: qk.execution(workspaceId, executionId) });
      toast.success(
        summary.status === 'CANCELLED'
          ? 'Execution cancelled'
          : 'Cancellation requested; running nodes are stopping',
      );
    },
    onError: (err) =>
      toast.error(
        err instanceof ApiError && err.status === 409
          ? 'This execution already finished or is already stopping.'
          : errorMessage(err),
      ),
  });
  const [rerunKey, setRerunKey] = useState(() => crypto.randomUUID());
  const rerun = useMutation({
    mutationFn: () =>
      unwrap(
        api.POST('/workspaces/{workspaceId}/executions/{executionId}/rerun', {
          params: { path: { workspaceId, executionId }, header: { 'Idempotency-Key': rerunKey } },
        }),
      ),
    onSuccess: (summary) => {
      setRerunKey(crypto.randomUUID());
      void qc.invalidateQueries({ queryKey: qk.executions(workspaceId) });
      toast.success('Started a new execution');
      navigate(`/w/${workspaceId}/executions/${summary.id}`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (detail.isPending) return <LoadingRows rows={8} label="Loading execution" />;
  if (detail.isError)
    return <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />;
  const ex = detail.data;
  const duration = ex.durationMs ?? durationBetween(ex.startedAt, ex.finishedAt, now);
  const selectedNode = selected ? (nodeById.get(selected) ?? null) : null;
  const statusMeta = EXECUTION_STATUS_META[ex.status];

  return (
    <>
      <header className="border-b border-border bg-surface px-6 pb-3 pt-4">
        <Link
          to={`/w/${workspaceId}/executions`}
          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-3.5" aria-hidden /> Executions
        </Link>
        <div className="mt-1 flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-[-0.01em]">
            {ex.workflowName}{' '}
            <span className="font-normal text-muted-foreground">v{ex.workflowVersion}</span>
          </h1>
          <ExecutionStatusBadge status={ex.status} />
          <ConnectionIndicator status={stream.connection} />
          <div className="ml-auto flex gap-2">
            {canCancel && active && ex.status !== 'CANCELLING' ? (
              <Button variant="danger-outline" size="sm" onClick={() => setConfirm('cancel')}>
                <Ban /> Cancel
              </Button>
            ) : null}
            {canRun && !active ? (
              <Button size="sm" onClick={() => setConfirm('rerun')}>
                <RotateCw /> Re-run
              </Button>
            ) : null}
          </div>
        </div>
        <dl className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-xs">
          <div className="flex gap-1.5">
            <dt className="text-muted-foreground">Execution</dt>
            <dd className="font-mono">{ex.id}</dd>
          </div>
          <div className="flex gap-1.5">
            <dt className="text-muted-foreground">Trigger</dt>
            <dd className="capitalize">
              {ex.triggerType}
              {ex.scheduledFor ? ` · scheduled for ${formatDateTime(ex.scheduledFor)}` : ''}
            </dd>
          </div>
          <div className="flex gap-1.5">
            <dt className="text-muted-foreground">Queued</dt>
            <dd title={formatDateTime(ex.createdAt)}>{formatRelative(ex.createdAt)}</dd>
          </div>
          <div className="flex gap-1.5">
            <dt className="text-muted-foreground">Duration</dt>
            <dd className="tabular">{formatDuration(duration)}</dd>
          </div>
          {ex.rerunOfExecutionId ? (
            <div className="flex gap-1.5">
              <dt className="text-muted-foreground">Re-run of</dt>
              <dd>
                <Link
                  to={`/w/${workspaceId}/executions/${ex.rerunOfExecutionId}`}
                  className="font-mono text-accent hover:underline"
                >
                  {shortId(ex.rerunOfExecutionId)}
                </Link>
              </dd>
            </div>
          ) : null}
          <div className="flex gap-1.5">
            <dt className="text-muted-foreground">Workflow</dt>
            <dd>
              <Link
                to={`/w/${workspaceId}/workflows/${ex.workflowId}`}
                className="text-accent hover:underline"
              >
                Open editor
              </Link>
            </dd>
          </div>
        </dl>
        <p className="sr-only" aria-live="polite">
          Execution status: {statusMeta.label}
        </p>
      </header>
      <PageBody className="flex flex-col gap-4">
        {ex.error ? (
          <div
            role="alert"
            className="rounded-sm border border-danger/30 bg-danger-soft px-4 py-2.5 text-[13px] text-danger"
          >
            <span className="font-medium">{statusMeta.label}:</span> {ex.error.message}
            {ex.error.nodeId ? (
              <button
                className="ml-2 font-mono text-xs underline"
                onClick={() => setSelected(ex.error!.nodeId!)}
              >
                inspect {ex.error.nodeId}
              </button>
            ) : null}
          </div>
        ) : null}
        {ex.status === 'CANCELLING' ? (
          <p className="rounded-sm bg-warning-soft px-4 py-2 text-[13px] text-warning">
            No new nodes will start. Running nodes are being asked to stop; side effects they
            already performed cannot be undone.
          </p>
        ) : null}
        <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
          <Panel
            title="Graph"
            actions={
              <span className="text-xs text-muted-foreground">
                Immutable version {ex.workflowVersion} · click a node to inspect it
              </span>
            }
          >
            <div className="h-[52vh] min-h-80">
              <ErrorBoundary>
                <ReadOnlyGraph
                  definition={ex.version.definition as unknown as WorkflowDefinition}
                  presentation={ex.version.presentation as WorkflowPresentation}
                  runtime={runtime}
                  edgeStates={edgeStates}
                  selectedNodeId={selected}
                  onNodeClick={setSelected}
                  ariaLabel="Execution graph"
                />
              </ErrorBoundary>
            </div>
          </Panel>
          <Panel
            title="Timeline"
            actions={
              <span className="text-xs text-muted-foreground tabular">
                {stream.events.length} events
              </span>
            }
            bodyClassName="max-h-[52vh] overflow-y-auto"
          >
            {stream.connection === 'connecting' && stream.events.length === 0 ? (
              <LoadingRows rows={5} label="Loading events" />
            ) : (
              <Timeline events={stream.events} onSelectNode={setSelected} />
            )}
          </Panel>
        </div>
        <Panel title="Nodes">
          {nodes.isPending ? (
            <LoadingRows rows={4} />
          ) : nodes.isError ? (
            <ErrorState error={nodes.error} onRetry={() => void nodes.refetch()} />
          ) : (
            <Table>
              <THead>
                <tr>
                  <TH>Node</TH>
                  <TH>Type</TH>
                  <TH>State</TH>
                  <TH>Attempts</TH>
                  <TH>Started</TH>
                  <TH className="text-right">Duration</TH>
                </tr>
              </THead>
              <tbody>
                {nodes.data.items.map((n) => {
                  const r = runtime[n.nodeId];
                  return (
                    <TR key={n.id} className="cursor-pointer" onClick={() => setSelected(n.nodeId)}>
                      <TD>
                        <button
                          className="font-mono text-xs text-accent hover:underline"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelected(n.nodeId);
                          }}
                        >
                          {n.nodeId}
                        </button>
                      </TD>
                      <TD className="text-muted-foreground">{n.nodeType}</TD>
                      <TD>{r ? <NodeStateBadge state={r.state} /> : null}</TD>
                      <TD className="tabular text-muted-foreground">
                        {n.attempt}/{n.maxAttempts}
                        {n.nextAttemptAt && r?.state === 'RETRY_WAIT' ? (
                          <span className="block text-xs">
                            next {formatRelative(n.nextAttemptAt)}
                          </span>
                        ) : null}
                      </TD>
                      <TD className="text-muted-foreground">
                        {n.startedAt ? formatRelative(n.startedAt) : '—'}
                      </TD>
                      <TD className="text-right tabular text-muted-foreground">
                        {formatDuration(r?.durationMs ?? null)}
                      </TD>
                    </TR>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Panel>
        <Panel title="Trigger input">
          <div className="p-4">
            {canReadPayloads ? (
              <JsonView value={ex.triggerInput} emptyLabel="No input." />
            ) : (
              <p className="text-[13px] text-muted-foreground">
                Your role cannot view execution payloads.
              </p>
            )}
          </div>
        </Panel>
        {active && stream.connection !== 'live' && stream.connection !== 'connecting' ? (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Spinner className="size-3.5" /> Live updates paused; the page reconnects automatically
            and catches up on missed events.
          </p>
        ) : null}
      </PageBody>
      <NodeDrawer
        node={selectedNode}
        open={!!selectedNode}
        onOpenChange={(o) => !o && setSelected(null)}
        canReadPayloads={canReadPayloads}
      />
      <ConfirmDialog
        open={confirm === 'cancel'}
        onOpenChange={(o) => setConfirm(o ? 'cancel' : null)}
        title="Cancel this execution?"
        description="No new nodes will start and running nodes are asked to stop. Requests or emails already sent cannot be undone."
        confirmLabel="Cancel execution"
        destructive
        onConfirm={() => cancel.mutateAsync()}
      />
      <ConfirmDialog
        open={confirm === 'rerun'}
        onOpenChange={(o) => setConfirm(o ? 'rerun' : null)}
        title="Re-run this execution?"
        description={`Starts a new execution of version ${ex.workflowVersion} with the same input. This execution stays unchanged.`}
        confirmLabel="Re-run"
        onConfirm={() => rerun.mutateAsync()}
      />
    </>
  );
}
