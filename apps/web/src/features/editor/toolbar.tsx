import {
  ArrowLeft,
  Check,
  CloudOff,
  Download,
  History,
  Keyboard,
  Loader2,
  MoreHorizontal,
  Play,
  Redo2,
  Save,
  Undo2,
  Upload,
} from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { Tooltip } from '@/components/ui/tooltip';
import { formatRelative } from '@/lib/format';
import type { SaveStatus } from './model/draft-saver';
import { useEditor } from './model/context';

interface ToolbarProps {
  workspaceId: string;
  name: string;
  latestVersion: number | null;
  hasUnpublishedChanges: boolean;
  saveStatus: SaveStatus;
  lastSavedAt: string | null;
  canWrite: boolean;
  canPublish: boolean;
  canRun: boolean;
  publishing: boolean;
  onRename: (name: string) => void;
  onSave: () => void;
  onPublish: () => void;
  onRun: () => void;
  onHistory: () => void;
  onExport: () => void;
  onShortcuts: () => void;
}

function SaveIndicator({
  status,
  lastSavedAt,
  dirty,
}: {
  status: SaveStatus;
  lastSavedAt: string | null;
  dirty: boolean;
}) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 15_000);
    return () => clearInterval(t);
  }, []);
  let content: React.ReactNode;
  if (status === 'saving')
    content = (
      <>
        <Loader2 className="size-3.5 animate-spin" aria-hidden /> Saving…
      </>
    );
  else if (status === 'error')
    content = (
      <>
        <CloudOff className="size-3.5 text-danger" aria-hidden /> Not saved
      </>
    );
  else if (status === 'conflict')
    content = <span className="text-warning">Conflict — choose a version</span>;
  else if (dirty) content = <>Unsaved changes</>;
  else
    content = (
      <>
        <Check className="size-3.5 text-success" aria-hidden />{' '}
        {lastSavedAt ? `Saved ${formatRelative(lastSavedAt)}` : 'All changes saved'}
      </>
    );
  return (
    <span
      role="status"
      aria-live="polite"
      className="hidden items-center gap-1 text-xs text-muted-foreground lg:inline-flex"
    >
      {content}
    </span>
  );
}

export function EditorToolbar(p: ToolbarProps) {
  const dirty = useEditor((s) => s.version !== s.savedVersion);
  const canUndo = useEditor((s) => s.past.length > 0);
  const canRedo = useEditor((s) => s.future.length > 0);
  const revision = useEditor((s) => s.revision);
  const undo = useEditor((s) => s.undo);
  const redo = useEditor((s) => s.redo);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(p.name);
  const nameId = useId();

  const commitName = () => {
    setEditing(false);
    const trimmed = name.trim();
    if (trimmed && trimmed !== p.name) p.onRename(trimmed);
    else setName(p.name);
  };

  return (
    <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-surface px-3">
      <Tooltip content="All workflows">
        <Button asChild variant="ghost" size="icon-sm">
          <Link to={`/w/${p.workspaceId}/workflows`} aria-label="Back to workflows">
            <ArrowLeft />
          </Link>
        </Button>
      </Tooltip>
      <div className="flex min-w-0 items-center gap-2">
        {editing ? (
          <>
            <label htmlFor={nameId} className="sr-only">
              Workflow name
            </label>
            <Input
              id={nameId}
              autoFocus
              value={name}
              maxLength={120}
              className="h-7 w-64"
              onChange={(e) => setName(e.target.value)}
              onBlur={commitName}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitName();
                if (e.key === 'Escape') {
                  setName(p.name);
                  setEditing(false);
                }
              }}
            />
          </>
        ) : (
          <button
            className="truncate rounded-sm px-1 text-[15px] font-semibold hover:bg-surface-2 disabled:hover:bg-transparent"
            disabled={!p.canWrite}
            onClick={() => {
              setName(p.name);
              setEditing(true);
            }}
            title={p.canWrite ? 'Rename' : undefined}
          >
            {p.name}
          </button>
        )}
        {p.latestVersion ? (
          <Badge
            tone={p.hasUnpublishedChanges || dirty ? 'warning' : 'success'}
            title="Latest published version"
          >
            v{p.latestVersion}
            {p.hasUnpublishedChanges || dirty ? ' · draft changed' : ' · published'}
          </Badge>
        ) : (
          <Badge tone="neutral">Draft · never published</Badge>
        )}
        <span
          className="hidden font-mono text-[11px] text-muted-foreground xl:inline"
          title="Draft revision on the server"
        >
          rev {revision}
        </span>
      </div>
      <div className="ml-auto flex items-center gap-1.5">
        <SaveIndicator status={p.saveStatus} lastSavedAt={p.lastSavedAt} dirty={dirty} />
        {p.canWrite ? (
          <>
            <Tooltip content="Undo (⌘Z)">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Undo"
                disabled={!canUndo}
                onClick={undo}
              >
                <Undo2 />
              </Button>
            </Tooltip>
            <Tooltip content="Redo (⌘⇧Z)">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Redo"
                disabled={!canRedo}
                onClick={redo}
              >
                <Redo2 />
              </Button>
            </Tooltip>
          </>
        ) : null}
        <Tooltip content="Version history">
          <Button variant="ghost" size="icon-sm" aria-label="Version history" onClick={p.onHistory}>
            <History />
          </Button>
        </Tooltip>
        <Menu>
          <MenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="More actions">
              <MoreHorizontal />
            </Button>
          </MenuTrigger>
          <MenuContent>
            <MenuItem onSelect={p.onExport}>
              <Download /> Export JSON
            </MenuItem>
            <MenuItem onSelect={p.onShortcuts}>
              <Keyboard /> Keyboard shortcuts
            </MenuItem>
            <MenuSeparator />
            <MenuItem asChild>
              <Link to={`/w/${p.workspaceId}/workflows`}>
                <ArrowLeft /> All workflows
              </Link>
            </MenuItem>
          </MenuContent>
        </Menu>
        {p.canWrite ? (
          <Button size="sm" onClick={p.onSave} disabled={!dirty || p.saveStatus === 'saving'}>
            <Save /> Save
          </Button>
        ) : null}
        {p.canPublish ? (
          <Button size="sm" onClick={p.onPublish} disabled={p.publishing}>
            <Upload /> {p.publishing ? 'Publishing…' : 'Publish'}
          </Button>
        ) : null}
        {p.canRun ? (
          <Button size="sm" variant="primary" onClick={p.onRun}>
            <Play /> Run
          </Button>
        ) : null}
      </div>
    </div>
  );
}
