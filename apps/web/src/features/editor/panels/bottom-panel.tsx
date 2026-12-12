import { useQuery } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, ChevronDown, ChevronUp } from 'lucide-react';
import { Link } from 'react-router';
import type { ValidationIssue } from '@flowforge/workflow-schema';
import { ExecutionStatusBadge } from '@/components/status/status-badge';
import { isExecutionActive } from '@/components/status/status-meta';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { EmptyState, ErrorState, LoadingRows } from '@/components/ui/states';
import { api, unwrap } from '@/lib/api';
import { formatDuration, formatRelative, shortId } from '@/lib/format';
import { qk } from '@/lib/query-keys';
import { cn } from '@/lib/utils';

interface BottomPanelProps {
  open: boolean;
  onToggle: () => void;
  tab: string;
  onTab: (tab: string) => void;
  clientIssues: ValidationIssue[];
  serverIssues: ValidationIssue[] | null;
  onFocusNode: (nodeId: string) => void;
  workspaceId: string;
  workflowId: string;
}

function IssueList({
  issues,
  onFocusNode,
}: {
  issues: ValidationIssue[];
  onFocusNode: (id: string) => void;
}) {
  return (
    <ul className="divide-y divide-border">
      {issues.map((i, idx) => (
        <li key={idx} className="flex items-start gap-2 px-4 py-1.5 text-[13px]">
          <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0 text-danger" />
          <span className="flex-1">{i.message}</span>
          <code className="hidden font-mono text-[11px] text-muted-foreground sm:inline">
            {i.code}
          </code>
          {i.nodeId ? (
            <Button
              variant="link"
              size="sm"
              className="h-auto"
              onClick={() => onFocusNode(i.nodeId!)}
            >
              Show {i.nodeId}
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function RecentRuns({ workspaceId, workflowId }: { workspaceId: string; workflowId: string }) {
  const runs = useQuery({
    queryKey: qk.executionList(workspaceId, { workflowId, limit: 10 }),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/executions', {
          params: { path: { workspaceId }, query: { workflowId, limit: 10 } },
          signal,
        }),
      ),
    refetchInterval: (q) =>
      q.state.data?.items.some((e) => isExecutionActive(e.status)) ? 2000 : false,
  });
  if (runs.isPending) return <LoadingRows rows={3} />;
  if (runs.isError) return <ErrorState error={runs.error} onRetry={() => void runs.refetch()} />;
  if (runs.data.items.length === 0)
    return (
      <EmptyState
        title="No runs yet"
        description="Publish the workflow, then use Run to start an execution."
        className="py-6"
      />
    );
  return (
    <ul className="divide-y divide-border" aria-live="polite">
      {runs.data.items.map((e) => (
        <li key={e.id} className="flex items-center gap-3 px-4 py-1.5 text-[13px]">
          <ExecutionStatusBadge status={e.status} />
          <Link
            to={`/w/${workspaceId}/executions/${e.id}`}
            className="font-mono text-xs text-accent hover:underline"
          >
            {shortId(e.id)}
          </Link>
          <span className="text-muted-foreground">v{e.workflowVersion}</span>
          <span className="text-muted-foreground">{e.triggerType}</span>
          <span className="ml-auto tabular text-muted-foreground">
            {formatDuration(e.durationMs)}
          </span>
          <span className="w-28 text-right text-muted-foreground">
            {formatRelative(e.createdAt)}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function BottomPanel({
  open,
  onToggle,
  tab,
  onTab,
  clientIssues,
  serverIssues,
  onFocusNode,
  workspaceId,
  workflowId,
}: BottomPanelProps) {
  const issueCount = clientIssues.length;
  return (
    <section
      aria-label="Validation and runs"
      className={cn(
        'flex shrink-0 flex-col border-t border-border bg-surface',
        open ? 'h-56' : 'h-9',
      )}
    >
      <Tabs
        value={tab}
        onValueChange={(t) => {
          onTab(t);
          if (!open) onToggle();
        }}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="flex h-9 shrink-0 items-center gap-2 px-3">
          <TabsList className="h-9 border-0">
            <TabsTrigger value="validation" className="pb-1.5 pt-2">
              {issueCount ? (
                <AlertCircle className="size-3.5 text-danger" aria-hidden />
              ) : (
                <CheckCircle2 className="size-3.5 text-success" aria-hidden />
              )}
              Validation {issueCount ? `(${issueCount})` : ''}
            </TabsTrigger>
            <TabsTrigger value="runs" className="pb-1.5 pt-2">
              Runs
            </TabsTrigger>
          </TabsList>
          <Button
            variant="ghost"
            size="icon-sm"
            className="ml-auto"
            aria-label={open ? 'Collapse panel' : 'Expand panel'}
            aria-expanded={open}
            onClick={onToggle}
          >
            {open ? <ChevronDown /> : <ChevronUp />}
          </Button>
        </div>
        {open ? (
          <div className="min-h-0 flex-1 overflow-y-auto border-t border-border">
            <TabsContent value="validation">
              {issueCount === 0 ? (
                <p className="flex items-center gap-2 px-4 py-3 text-[13px] text-muted-foreground">
                  <CheckCircle2 className="size-4 text-success" aria-hidden /> No problems found.
                  The server re-validates when you publish.
                </p>
              ) : (
                <IssueList issues={clientIssues} onFocusNode={onFocusNode} />
              )}
              {serverIssues && serverIssues.length > 0 ? (
                <div className="border-t border-border">
                  <p className="px-4 pt-2 text-xs font-medium text-muted-foreground">
                    Reported by the server on the last publish attempt
                  </p>
                  <IssueList issues={serverIssues} onFocusNode={onFocusNode} />
                </div>
              ) : null}
            </TabsContent>
            <TabsContent value="runs">
              <RecentRuns workspaceId={workspaceId} workflowId={workflowId} />
            </TabsContent>
          </div>
        ) : null}
      </Tabs>
    </section>
  );
}
