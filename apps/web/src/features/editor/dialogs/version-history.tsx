import { useMutation } from '@tanstack/react-query';
import { History } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import type { WorkflowDefinition, WorkflowPresentation } from '@flowforge/workflow-schema';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm';
import { Dialog, SheetContent } from '@/components/ui/dialog';
import { EmptyState, ErrorState, LoadingRows } from '@/components/ui/states';
import { useVersion, useVersions, type WorkflowDetail } from '@/features/workflows/api';
import { api, errorMessage, unwrap } from '@/lib/api';
import { formatDateTime, formatRelative } from '@/lib/format';
import { cn } from '@/lib/utils';
import { ReadOnlyGraph } from '../canvas/readonly-graph';

interface Props {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  workspaceId: string;
  workflowId: string;
  canRestore: boolean;
  dirty: boolean;
  /** Flushes local edits so the restore is based on the current server revision. */
  getRevision: () => Promise<number>;
  onRestored: (wf: WorkflowDetail) => void;
}

export function VersionHistory({
  open,
  onOpenChange,
  workspaceId,
  workflowId,
  canRestore,
  dirty,
  getRevision,
  onRestored,
}: Props) {
  const versions = useVersions(workspaceId, workflowId, open);
  const [selected, setSelected] = useState<number | null>(null);
  const [confirming, setConfirming] = useState(false);
  const detail = useVersion(workspaceId, workflowId, selected);
  const restore = useMutation({
    mutationFn: async (version: number) =>
      unwrap(
        api.POST('/workspaces/{workspaceId}/workflows/{workflowId}/versions/{version}/restore', {
          params: { path: { workspaceId, workflowId, version } },
          body: { revision: await getRevision() },
        }),
      ),
    onSuccess: (wf) => {
      toast.success(`Version ${selected} restored into the draft`);
      onRestored(wf);
      onOpenChange(false);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <SheetContent
        title="Version history"
        description="Published versions are immutable. Restoring copies one into the draft; it does not change existing executions."
        className="max-w-3xl"
      >
        {versions.isPending ? (
          <LoadingRows rows={4} />
        ) : versions.isError ? (
          <ErrorState error={versions.error} onRetry={() => void versions.refetch()} />
        ) : versions.data.items.length === 0 ? (
          <EmptyState
            icon={<History />}
            title="Nothing published yet"
            description="Publish the draft to create version 1."
          />
        ) : (
          <div className="flex flex-col gap-4">
            <ul className="divide-y divide-border rounded-sm border border-border">
              {versions.data.items.map((v) => (
                <li key={v.id}>
                  <button
                    onClick={() => setSelected(v.version)}
                    aria-pressed={selected === v.version}
                    className={cn(
                      'flex w-full items-center gap-3 px-3 py-2 text-left text-[13px] hover:bg-surface-2',
                      selected === v.version && 'bg-accent-soft',
                    )}
                  >
                    <span className="w-10 font-medium">v{v.version}</span>
                    <span className="text-muted-foreground" title={formatDateTime(v.publishedAt)}>
                      {formatRelative(v.publishedAt)}
                    </span>
                    <span className="truncate text-muted-foreground">
                      by {v.publishedBy?.displayName ?? 'a former member'}
                    </span>
                    <code
                      className="ml-auto font-mono text-[11px] text-muted-foreground"
                      title="Definition hash"
                    >
                      {v.definitionHash.slice(0, 10)}
                    </code>
                  </button>
                </li>
              ))}
            </ul>
            {selected !== null ? (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold">Version {selected}</h3>
                  {canRestore ? (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={!detail.data || restore.isPending}
                      onClick={() => setConfirming(true)}
                    >
                      Restore into draft
                    </Button>
                  ) : null}
                </div>
                <div className="h-80 overflow-hidden rounded-sm border border-border">
                  {detail.data ? (
                    <ReadOnlyGraph
                      definition={detail.data.definition as unknown as WorkflowDefinition}
                      presentation={detail.data.presentation as WorkflowPresentation}
                      ariaLabel={`Graph of version ${selected}`}
                    />
                  ) : detail.isError ? (
                    <ErrorState error={detail.error} />
                  ) : (
                    <LoadingRows rows={3} />
                  )}
                </div>
              </div>
            ) : (
              <p className="text-[13px] text-muted-foreground">Select a version to preview it.</p>
            )}
          </div>
        )}
        <ConfirmDialog
          open={confirming}
          onOpenChange={setConfirming}
          title={`Restore version ${selected}?`}
          description={
            dirty
              ? 'The draft is replaced with this version. Your unsaved changes are saved first and then replaced.'
              : 'The draft is replaced with this version. You can still undo by restoring another version.'
          }
          confirmLabel="Restore"
          onConfirm={() => restore.mutateAsync(selected!)}
        />
      </SheetContent>
    </Dialog>
  );
}
