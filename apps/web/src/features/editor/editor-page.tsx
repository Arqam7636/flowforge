import { useQueryClient } from '@tanstack/react-query';
import { ReactFlowProvider, useReactFlow } from '@xyflow/react';
import { Monitor, WifiOff } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router';
import { toast } from 'sonner';
import { useStore } from 'zustand';
import {
  validateWorkflow,
  type ValidationIssue,
  type WorkflowDefinition,
  type WorkflowPresentation,
} from '@flowforge/workflow-schema';
import { ErrorBoundary } from '@/app/route-error';
import { Button } from '@/components/ui/button';
import { ErrorState, Spinner } from '@/components/ui/states';
import { useCan } from '@/features/auth/session';
import {
  exportWorkflow,
  useUpdateWorkflow,
  useWorkflow,
  type WorkflowDetail,
} from '@/features/workflows/api';
import { api, ApiError, errorMessage, unwrap, type Schemas } from '@/lib/api';
import { downloadJson, slugifyFilename } from '@/lib/download';
import { qk } from '@/lib/query-keys';
import { useMediaQuery } from '@/lib/use-media-query';
import { EditorCanvas } from './canvas/editor-canvas';
import { CommandPalette } from './dialogs/command-palette';
import { ConflictDialog } from './dialogs/conflict-dialog';
import { PublishResultDialog } from './dialogs/publish-result-dialog';
import { RunDialog } from './dialogs/run-dialog';
import { ShortcutsDialog } from './dialogs/shortcuts-dialog';
import { VersionHistory } from './dialogs/version-history';
import { EditorStoreProvider } from './model/context';
import { DraftSaver, type SaveStatus } from './model/draft-saver';
import { graphToDefinition, nextNodePosition } from './model/graph';
import { createEditorStore, type EditorStore } from './model/store';
import { BottomPanel } from './panels/bottom-panel';
import { Inspector } from './panels/inspector';
import { Palette } from './panels/palette';
import { EditorToolbar } from './toolbar';

export function EditorPage() {
  const { workspaceId = '', workflowId = '' } = useParams();
  const workflow = useWorkflow(workspaceId, workflowId);
  if (workflow.isPending) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner className="size-5" />
        <span className="sr-only">Loading workflow</span>
      </div>
    );
  }
  if (workflow.isError) {
    return (
      <ErrorState
        error={workflow.error}
        onRetry={() => void workflow.refetch()}
        className="h-full justify-center"
      />
    );
  }
  return (
    <ReactFlowProvider>
      <LoadedEditor key={workflowId} workspaceId={workspaceId} workflow={workflow.data} />
    </ReactFlowProvider>
  );
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

/** Maps a 422 problem document from publish to validation issues (server-authoritative). */
function serverIssuesFrom(err: unknown, definition: WorkflowDefinition): ValidationIssue[] {
  if (!(err instanceof ApiError) || !err.problem?.errors) return [];
  return err.problem.errors.map((e) => {
    const match = /^\/nodes\/(\d+)/.exec(e.path);
    const nodeId = match ? definition.nodes[Number(match[1])]?.id : undefined;
    return {
      code: (e.code ?? 'SCHEMA_VIOLATION') as ValidationIssue['code'],
      message: e.message,
      path: e.path,
      ...(nodeId ? { nodeId } : {}),
    };
  });
}

function LoadedEditor({
  workspaceId,
  workflow,
}: {
  workspaceId: string;
  workflow: WorkflowDetail;
}) {
  const workflowId = workflow.id;
  const qc = useQueryClient();
  const [store] = useState<EditorStore>(() => {
    const s = createEditorStore();
    s.getState().load({
      definition: workflow.draft.definition as unknown as WorkflowDefinition,
      presentation: workflow.draft.presentation as WorkflowPresentation,
      revision: workflow.draft.revision,
    });
    return s;
  });
  const { fitView, setCenter, screenToFlowPosition } = useReactFlow();
  const canWrite = useCan(workspaceId, 'workflows.write');
  const canPublish = useCan(workspaceId, 'workflows.publish');
  const canRun = useCan(workspaceId, 'executions.run');
  const smallScreen = useMediaQuery('(max-width: 767px)');
  const readOnly = !canWrite || smallScreen || workflow.status === 'archived';

  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle');
  const [saveError, setSaveError] = useState<unknown>(null);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(workflow.draft.updatedAt);
  const [conflictBusy, setConflictBusy] = useState(false);
  const [dialog, setDialog] = useState<null | 'run' | 'history' | 'shortcuts' | 'palette'>(null);
  const [bottomOpen, setBottomOpen] = useState(false);
  const [bottomTab, setBottomTab] = useState('validation');
  const [serverIssues, setServerIssues] = useState<ValidationIssue[] | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [published, setPublished] = useState<Schemas['PublishResponse'] | null>(null);
  const [meta, setMeta] = useState({
    name: workflow.name,
    latestVersion: workflow.latestVersion,
    hasUnpublishedChanges: workflow.hasUnpublishedChanges,
  });
  const updateWorkflow = useUpdateWorkflow(workspaceId);

  const saver = useMemo(
    () =>
      new DraftSaver({
        read: () => {
          const s = store.getState();
          return {
            definition: s.definition(),
            presentation: s.presentation(),
            revision: s.revision,
            version: s.version,
            savedVersion: s.savedVersion,
          };
        },
        save: ({ definition, presentation, revision }) =>
          unwrap(
            api.PUT('/workspaces/{workspaceId}/workflows/{workflowId}/draft', {
              params: { path: { workspaceId, workflowId } },
              body: {
                revision,
                definition: definition as unknown as Schemas['WorkflowDefinition'],
                presentation: presentation as Schemas['WorkflowPresentation'],
              },
            }),
          ),
        onSaved: (version, result) => {
          store.getState().markSaved(version, result.revision);
          setLastSavedAt(result.updatedAt);
          setMeta((m) => ({ ...m, hasUnpublishedChanges: m.latestVersion !== null }));
        },
        onStatus: (status, error) => {
          setSaveStatus(status);
          setSaveError(status === 'error' ? error : null);
        },
      }),
    [store, workspaceId, workflowId],
  );

  // Schedule autosave whenever the local change counter moves.
  useEffect(() => {
    if (readOnly) return;
    return store.subscribe((s, prev) => {
      if (s.version !== prev.version && s.version !== s.savedVersion) saver.schedule();
    });
  }, [store, saver, readOnly]);

  // Persist what we can when leaving the editor; warn on tab close with unsaved edits.
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const s = store.getState();
      if (s.version !== s.savedVersion) e.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      void saver.flush();
      saver.dispose();
    };
  }, [store, saver]);

  // Client-side validation, recomputed only when the graph changes.
  // Nodes/edges/settings only change by reference when edited, so this memo tracks real edits.
  const nodes = useStore(store, (s) => s.nodes);
  const edges = useStore(store, (s) => s.edges);
  const settings = useStore(store, (s) => s.settings);
  const issues = useMemo(
    () => validateWorkflow(graphToDefinition({ nodes, edges, settings })).errors,
    [nodes, edges, settings],
  );

  const focusNode = useCallback(
    (nodeId: string) => {
      const node = store.getState().nodes.find((n) => n.id === nodeId);
      if (!node) return;
      store.getState().selectOnly(nodeId);
      void setCenter(node.position.x + 110, node.position.y + 30, { zoom: 1.1, duration: 250 });
    },
    [store, setCenter],
  );

  const addNodeAtCenter = useCallback(
    (type: string) => {
      const rect = document.querySelector('.react-flow')?.getBoundingClientRect();
      const p = screenToFlowPosition(
        rect
          ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
          : { x: 400, y: 300 },
      );
      store
        .getState()
        .addNode(type, nextNodePosition(store.getState().nodes) ?? { x: p.x - 110, y: p.y - 30 });
      store.getState().requestFit();
    },
    [store, screenToFlowPosition],
  );

  const save = useCallback(async () => {
    const ok = await saver.flush();
    if (!ok && saver.current === 'error')
      toast.error('The draft was not saved. Check your connection and try again.');
    return ok;
  }, [saver]);

  const reloadFromServer = async () => {
    setConflictBusy(true);
    try {
      const fresh = await qc.fetchQuery({
        queryKey: qk.workflow(workspaceId, workflowId),
        queryFn: () =>
          unwrap(
            api.GET('/workspaces/{workspaceId}/workflows/{workflowId}', {
              params: { path: { workspaceId, workflowId } },
            }),
          ),
        staleTime: 0,
      });
      store.getState().load({
        definition: fresh.draft.definition as unknown as WorkflowDefinition,
        presentation: fresh.draft.presentation as WorkflowPresentation,
        revision: fresh.draft.revision,
      });
      setMeta({
        name: fresh.name,
        latestVersion: fresh.latestVersion,
        hasUnpublishedChanges: fresh.hasUnpublishedChanges,
      });
      setLastSavedAt(fresh.draft.updatedAt);
      saver.resolveConflict();
      void fitView({ padding: '20%', duration: 200 });
      toast.success('Loaded the latest saved draft');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setConflictBusy(false);
    }
  };

  const overwriteServer = async () => {
    setConflictBusy(true);
    try {
      const fresh = await unwrap(
        api.GET('/workspaces/{workspaceId}/workflows/{workflowId}', {
          params: { path: { workspaceId, workflowId } },
        }),
      );
      store.getState().setRevision(fresh.draft.revision);
      saver.resolveConflict();
      if (await saver.flush()) toast.success('Your version was saved');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setConflictBusy(false);
    }
  };

  const publish = async () => {
    if (issues.length > 0) {
      setBottomTab('validation');
      setBottomOpen(true);
      toast.error(
        `Fix ${issues.length} problem${issues.length === 1 ? '' : 's'} before publishing.`,
      );
      return;
    }
    setPublishing(true);
    try {
      if (!(await save()) && saver.current !== 'saved' && saver.current !== 'idle') return;
      const result = await unwrap(
        api.POST('/workspaces/{workspaceId}/workflows/{workflowId}/publish', {
          params: { path: { workspaceId, workflowId } },
          body: { revision: store.getState().revision },
        }),
      );
      setServerIssues(null);
      setMeta((m) => ({
        ...m,
        latestVersion: result.version.version,
        hasUnpublishedChanges: false,
      }));
      void qc.invalidateQueries({ queryKey: qk.versions(workspaceId, workflowId) });
      void qc.invalidateQueries({ queryKey: [...qk.workflows(workspaceId), 'list'] });
      void qc.invalidateQueries({ queryKey: qk.workflowWebhook(workspaceId, workflowId) });
      void qc.invalidateQueries({ queryKey: qk.schedules(workspaceId) });
      setPublished(result);
    } catch (err) {
      if (err instanceof ApiError && err.status === 422) {
        setServerIssues(serverIssuesFrom(err, store.getState().definition()));
        setBottomTab('validation');
        setBottomOpen(true);
        toast.error('The server rejected the workflow. See the problems below.');
      } else if (err instanceof ApiError && err.status === 409) {
        toast.error(
          'The draft changed since your last save. Reload or keep your version, then publish again.',
        );
      } else {
        toast.error(errorMessage(err));
      }
    } finally {
      setPublishing(false);
    }
  };

  const exportJson = async () => {
    try {
      await save();
      const doc = await exportWorkflow(workspaceId, workflowId);
      downloadJson(`${slugifyFilename(meta.name)}.flowforge.json`, doc);
      if (doc.requiredCredentials.length)
        toast.info(
          `Credential references were removed from ${doc.requiredCredentials.length} node(s); select credentials again after importing.`,
        );
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const rename = (name: string) =>
    updateWorkflow.mutate(
      { workflowId, body: { name } },
      {
        onSuccess: (wf) => setMeta((m) => ({ ...m, name: wf.name })),
        onError: (err) => toast.error(errorMessage(err)),
      },
    );

  // Keyboard shortcuts (skipped while typing in form fields, except Cmd/Ctrl+S).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (mod && key === 's') {
        e.preventDefault();
        if (!readOnly) void save();
        return;
      }
      if (mod && key === 'k') {
        e.preventDefault();
        setDialog('palette');
        return;
      }
      if (isEditableTarget(e.target)) return;
      const s = store.getState();
      if (mod && key === 'z' && !readOnly) {
        e.preventDefault();
        if (e.shiftKey) s.redo();
        else s.undo();
      } else if (mod && key === 'y' && !readOnly) {
        e.preventDefault();
        s.redo();
      } else if (mod && key === 'c') {
        const n = s.copySelection();
        if (n) toast(`Copied ${n} node${n === 1 ? '' : 's'}`);
      } else if (mod && key === 'v' && !readOnly) {
        if (s.paste() === 0 && s.clipboard)
          toast.info('Nothing pasted: a workflow can only have one trigger.');
      } else if (e.key === '?') {
        setDialog('shortcuts');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [store, readOnly, save]);

  const offline = saveStatus === 'error' && saveError instanceof ApiError && saveError.status === 0;

  return (
    <EditorStoreProvider store={store}>
      <div className="flex h-full flex-col">
        <EditorToolbar
          workspaceId={workspaceId}
          name={meta.name}
          latestVersion={meta.latestVersion}
          hasUnpublishedChanges={meta.hasUnpublishedChanges}
          saveStatus={saveStatus}
          lastSavedAt={lastSavedAt}
          canWrite={!readOnly}
          canPublish={canPublish && !smallScreen}
          canRun={canRun}
          publishing={publishing}
          onRename={rename}
          onSave={() => void save()}
          onPublish={() => void publish()}
          onRun={async () => {
            if (!readOnly) await save();
            setDialog('run');
          }}
          onHistory={() => setDialog('history')}
          onExport={() => void exportJson()}
          onShortcuts={() => setDialog('shortcuts')}
        />
        {smallScreen ? (
          <p className="flex items-center gap-2 border-b border-border bg-surface-2 px-3 py-2 text-xs text-muted-foreground">
            <Monitor className="size-4 shrink-0" aria-hidden /> Editing needs a wider screen. You
            can inspect the workflow here; open it on a tablet or desktop to make changes.
          </p>
        ) : !canWrite ? (
          <p className="border-b border-border bg-surface-2 px-3 py-2 text-xs text-muted-foreground">
            You have view-only access to this workflow.
          </p>
        ) : workflow.status === 'archived' ? (
          <p className="border-b border-border bg-surface-2 px-3 py-2 text-xs text-muted-foreground">
            This workflow is archived. Restore it from the workflow list to edit.
          </p>
        ) : null}
        {saveStatus === 'error' ? (
          <div
            role="alert"
            className="flex items-center gap-2 border-b border-danger/30 bg-danger-soft px-3 py-1.5 text-xs text-danger"
          >
            {offline ? <WifiOff className="size-4" aria-hidden /> : null}
            {offline
              ? 'Cannot reach the server. Your changes are kept in this tab and will be saved when you retry.'
              : `Saving failed: ${errorMessage(saveError)}`}
            <Button size="sm" variant="ghost" className="ml-auto h-6" onClick={() => void save()}>
              Retry
            </Button>
          </div>
        ) : null}
        <div className="flex min-h-0 flex-1">
          {!readOnly ? (
            <aside
              aria-label="Node palette"
              className="hidden w-60 shrink-0 border-r border-border bg-surface lg:block"
            >
              <Palette disabled={readOnly} />
            </aside>
          ) : null}
          <div className="relative min-w-0 flex-1">
            <ErrorBoundary>
              <EditorCanvas readOnly={readOnly} issues={issues} />
            </ErrorBoundary>
          </div>
          <aside
            aria-label="Inspector"
            className="hidden w-[340px] shrink-0 overflow-y-auto border-l border-border bg-surface md:block"
          >
            <Inspector
              readOnly={readOnly}
              workspaceId={workspaceId}
              workflowId={workflowId}
              isPublished={meta.latestVersion !== null}
              issues={[...issues, ...(serverIssues ?? [])]}
            />
          </aside>
        </div>
        <BottomPanel
          open={bottomOpen}
          onToggle={() => setBottomOpen((o) => !o)}
          tab={bottomTab}
          onTab={setBottomTab}
          clientIssues={issues}
          serverIssues={serverIssues}
          onFocusNode={focusNode}
          workspaceId={workspaceId}
          workflowId={workflowId}
        />
      </div>
      <ConflictDialog
        open={saveStatus === 'conflict'}
        busy={conflictBusy}
        onReload={() => void reloadFromServer()}
        onOverwrite={() => void overwriteServer()}
      />
      <RunDialog
        open={dialog === 'run'}
        onOpenChange={(o) => setDialog(o ? 'run' : null)}
        workspaceId={workspaceId}
        workflowId={workflowId}
        latestVersion={meta.latestVersion}
      />
      <ShortcutsDialog
        open={dialog === 'shortcuts'}
        onOpenChange={(o) => setDialog(o ? 'shortcuts' : null)}
      />
      <CommandPalette
        open={dialog === 'palette'}
        onOpenChange={(o) => setDialog(o ? 'palette' : null)}
        onFocusNode={focusNode}
        onAddNode={addNodeAtCenter}
        readOnly={readOnly}
      />
      <VersionHistory
        open={dialog === 'history'}
        onOpenChange={(o) => setDialog(o ? 'history' : null)}
        workspaceId={workspaceId}
        workflowId={workflowId}
        canRestore={!readOnly}
        dirty={store.getState().version !== store.getState().savedVersion}
        getRevision={async () => {
          await saver.flush();
          return store.getState().revision;
        }}
        onRestored={(wf) => {
          store.getState().load({
            definition: wf.draft.definition as unknown as WorkflowDefinition,
            presentation: wf.draft.presentation as WorkflowPresentation,
            revision: wf.draft.revision,
          });
          setMeta({
            name: wf.name,
            latestVersion: wf.latestVersion,
            hasUnpublishedChanges: wf.hasUnpublishedChanges,
          });
          setLastSavedAt(wf.draft.updatedAt);
          void fitView({ padding: '20%', duration: 200 });
        }}
      />
      <PublishResultDialog result={published} onClose={() => setPublished(null)} />
    </EditorStoreProvider>
  );
}
