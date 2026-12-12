import {
  Archive,
  ArchiveRestore,
  Copy,
  Download,
  MoreHorizontal,
  Plus,
  Search,
  Upload,
  Workflow,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { ExecutionStatusBadge } from '@/components/status/status-badge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input, NativeSelect } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { PageBody, PageHeader, Panel } from '@/components/ui/page';
import { Segmented } from '@/components/ui/segmented';
import { EmptyState, ErrorState, LoadingRows } from '@/components/ui/states';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { useCan } from '@/features/auth/session';
import { errorMessage } from '@/lib/api';
import { downloadJson, slugifyFilename } from '@/lib/download';
import { formatDateTime, formatRelative } from '@/lib/format';
import { useDebounced } from '@/lib/use-debounced';
import {
  exportWorkflow,
  useDuplicateWorkflow,
  useUpdateWorkflow,
  useWorkflowList,
  type WorkflowFilters,
  type WorkflowSummary,
} from './api';
import { CreateWorkflowDialog } from './create-workflow-dialog';
import { ImportDialog } from './import-dialog';

const TRIGGER_LABEL = { manual: 'Manual', webhook: 'Webhook', schedule: 'Schedule' } as const;

function RowActions({ workspaceId, wf }: { workspaceId: string; wf: WorkflowSummary }) {
  const canWrite = useCan(workspaceId, 'workflows.write');
  const duplicate = useDuplicateWorkflow(workspaceId);
  const update = useUpdateWorkflow(workspaceId);
  const doExport = async () => {
    try {
      downloadJson(
        `${slugifyFilename(wf.name)}.flowforge.json`,
        await exportWorkflow(workspaceId, wf.id),
      );
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${wf.name}`}>
          <MoreHorizontal />
        </Button>
      </MenuTrigger>
      <MenuContent>
        <MenuItem onSelect={() => void doExport()}>
          <Download /> Export JSON
        </MenuItem>
        {canWrite ? (
          <>
            <MenuItem
              onSelect={() =>
                duplicate.mutate(wf.id, {
                  onSuccess: (copy) => toast.success(`Created ${copy.name}`),
                  onError: (e) => toast.error(errorMessage(e)),
                })
              }
            >
              <Copy /> Duplicate
            </MenuItem>
            <MenuSeparator />
            {wf.status === 'active' ? (
              <MenuItem
                onSelect={() =>
                  update.mutate(
                    { workflowId: wf.id, body: { status: 'archived' } },
                    {
                      onSuccess: () => toast.success(`Archived ${wf.name}`),
                      onError: (e) => toast.error(errorMessage(e)),
                    },
                  )
                }
              >
                <Archive /> Archive
              </MenuItem>
            ) : (
              <MenuItem
                onSelect={() =>
                  update.mutate(
                    { workflowId: wf.id, body: { status: 'active' } },
                    {
                      onSuccess: () => toast.success(`Restored ${wf.name}`),
                      onError: (e) => toast.error(errorMessage(e)),
                    },
                  )
                }
              >
                <ArchiveRestore /> Restore
              </MenuItem>
            )}
          </>
        ) : null}
      </MenuContent>
    </Menu>
  );
}

export function WorkflowsPage() {
  const { workspaceId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const canWrite = useCan(workspaceId, 'workflows.write');
  const [search, setSearch] = useState(params.get('q') ?? '');
  const debounced = useDebounced(search.trim(), 300);
  const status = (
    params.get('status') === 'archived' ? 'archived' : 'active'
  ) as WorkflowFilters['status'];
  const sort = (
    ['name', 'created'].includes(params.get('sort') ?? '') ? params.get('sort') : 'updated'
  ) as WorkflowFilters['sort'];
  const [creating, setCreating] = useState(params.get('create') === '1');
  const [importing, setImporting] = useState(false);
  const list = useWorkflowList(workspaceId, { search: debounced, status, sort });

  useEffect(() => {
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (debounced) n.set('q', debounced);
        else n.delete('q');
        n.delete('create');
        return n;
      },
      { replace: true },
    );
  }, [debounced, setParams]);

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

  const items = list.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <>
      <PageHeader
        title="Workflows"
        description="Draft, publish and run workflows. Published versions never change."
        actions={
          canWrite ? (
            <>
              <Button onClick={() => setImporting(true)}>
                <Upload /> Import
              </Button>
              <Button variant="primary" onClick={() => setCreating(true)}>
                <Plus /> Create workflow
              </Button>
            </>
          ) : undefined
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full max-w-xs">
            <Search
              aria-hidden
              className="absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              aria-label="Search workflows"
              placeholder="Search by name"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-8"
            />
          </div>
          <Segmented
            label="Status"
            value={status}
            onChange={(v) => setParam('status', v === 'active' ? null : v)}
            options={[
              { value: 'active', label: 'Active' },
              { value: 'archived', label: 'Archived' },
            ]}
          />
          <label className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
            Sort by
            <NativeSelect
              className="h-7 w-auto text-xs"
              value={sort}
              onChange={(e) =>
                setParam('sort', e.target.value === 'updated' ? null : e.target.value)
              }
            >
              <option value="updated">Last modified</option>
              <option value="name">Name</option>
              <option value="created">Created</option>
            </NativeSelect>
          </label>
        </div>
      </PageHeader>
      <PageBody>
        <Panel>
          {list.isPending ? (
            <LoadingRows rows={6} label="Loading workflows" />
          ) : list.isError ? (
            <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          ) : items.length === 0 ? (
            debounced ? (
              <EmptyState
                icon={<Search />}
                title={`No ${status} workflow matches “${debounced}”`}
                description="Try another name or clear the search."
                action={
                  <Button size="sm" onClick={() => setSearch('')}>
                    Clear search
                  </Button>
                }
              />
            ) : status === 'archived' ? (
              <EmptyState
                icon={<Archive />}
                title="No archived workflows"
                description="Archived workflows keep their versions and history but cannot be run."
              />
            ) : (
              <EmptyState
                icon={<Workflow />}
                title="Create your first workflow"
                description="Workflows chain triggers, HTTP calls, conditions and transforms. Start from scratch or import an export."
                action={
                  canWrite ? (
                    <Button variant="primary" onClick={() => setCreating(true)}>
                      <Plus /> Create workflow
                    </Button>
                  ) : undefined
                }
              />
            )
          ) : (
            <>
              <Table aria-busy={list.isFetching}>
                <THead>
                  <tr>
                    <TH>Name</TH>
                    <TH>Trigger</TH>
                    <TH>Published</TH>
                    <TH>Last run</TH>
                    <TH>Modified</TH>
                    <TH className="w-10">
                      <span className="sr-only">Actions</span>
                    </TH>
                  </tr>
                </THead>
                <tbody>
                  {items.map((wf) => (
                    <TR key={wf.id}>
                      <TD className="max-w-md">
                        <Link
                          to={`/w/${workspaceId}/workflows/${wf.id}`}
                          className="font-medium hover:underline"
                        >
                          {wf.name}
                        </Link>
                        {wf.description ? (
                          <p className="truncate text-xs text-muted-foreground">{wf.description}</p>
                        ) : null}
                      </TD>
                      <TD className="text-muted-foreground">
                        {wf.triggerType ? TRIGGER_LABEL[wf.triggerType] : '—'}
                      </TD>
                      <TD>
                        {wf.latestVersion ? (
                          <span className="flex items-center gap-1.5">
                            <span className="tabular">v{wf.latestVersion}</span>
                            {wf.hasUnpublishedChanges ? (
                              <Badge tone="warning">draft changed</Badge>
                            ) : null}
                          </span>
                        ) : (
                          <Badge tone="neutral">Not published</Badge>
                        )}
                      </TD>
                      <TD>
                        {wf.lastExecution ? (
                          <Link
                            to={`/w/${workspaceId}/executions/${wf.lastExecution.id}`}
                            className="inline-flex items-center gap-2 hover:underline"
                          >
                            <ExecutionStatusBadge status={wf.lastExecution.status} />
                            <span className="text-xs text-muted-foreground">
                              {formatRelative(wf.lastExecution.createdAt)}
                            </span>
                          </Link>
                        ) : (
                          <span className="text-muted-foreground">Never</span>
                        )}
                      </TD>
                      <TD
                        className="whitespace-nowrap text-muted-foreground"
                        title={formatDateTime(wf.updatedAt)}
                      >
                        {formatRelative(wf.updatedAt)}
                        {wf.createdBy ? (
                          <span className="block text-xs">by {wf.createdBy.displayName}</span>
                        ) : null}
                      </TD>
                      <TD>
                        <RowActions workspaceId={workspaceId} wf={wf} />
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
                    {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </Panel>
      </PageBody>
      <CreateWorkflowDialog open={creating} onOpenChange={setCreating} workspaceId={workspaceId} />
      <ImportDialog open={importing} onOpenChange={setImporting} workspaceId={workspaceId} />
    </>
  );
}
