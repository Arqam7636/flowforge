import { Handle, Position, type NodeProps } from '@xyflow/react';
import { AlertCircle } from 'lucide-react';
import { memo } from 'react';
import { getNodeDefinition } from '@flowforge/workflow-schema';
import { NODE_STATE_META } from '@/components/status/status-meta';
import { formatDuration } from '@/lib/format';
import { cn } from '@/lib/utils';
import { nodeLabel } from '../model/graph';
import type { EditorNode } from '../model/types';
import { NodeTypeIcon } from './node-icons';
import { nodeSummary } from './node-summary';

const RAIL: Record<string, string> = {
  neutral: 'bg-border-strong',
  accent: 'bg-accent',
  success: 'bg-success',
  danger: 'bg-danger',
  warning: 'bg-warning',
  waiting: 'bg-waiting',
  unknown: 'bg-unknown',
  outline: 'bg-border-strong',
};

const STATE_TEXT: Record<string, string> = {
  neutral: 'text-muted-foreground',
  accent: 'text-accent',
  success: 'text-success',
  danger: 'text-danger',
  warning: 'text-warning',
  waiting: 'text-waiting',
  unknown: 'text-unknown',
  outline: 'text-muted-foreground',
};

/**
 * Canvas card shared by the editor and the execution view. The left rail carries state colour;
 * the state is always also written out (label) so colour is never the only signal.
 */
function WorkflowNodeCard({ id, data, selected }: NodeProps<EditorNode>) {
  const def = getNodeDefinition(data.type, data.typeVersion);
  const runtime = data.runtime;
  const meta = runtime ? NODE_STATE_META[runtime.state] : null;
  const isTrigger = def?.category === 'trigger';
  const sourceHandles = def?.sourceHandles ?? ['out'];
  const multiHandle = sourceHandles.length > 1;
  const StateIcon = meta?.icon;

  return (
    <div
      className={cn(
        'relative flex w-[220px] overflow-hidden rounded-md border bg-surface text-left shadow-[0_1px_2px_rgb(0_0_0/0.06)]',
        selected ? 'border-accent ring-2 ring-accent/25' : 'border-border-strong',
        runtime?.state === 'SKIPPED' || runtime?.state === 'PENDING' ? 'opacity-70' : null,
      )}
      data-testid={`node-${id}`}
    >
      <div
        aria-hidden
        className={cn(
          'w-1 shrink-0',
          meta ? RAIL[meta.tone] : isTrigger ? 'bg-accent' : 'bg-border-strong',
        )}
      />
      <div className="min-w-0 flex-1 px-2.5 py-2">
        <div className="flex items-center gap-1.5">
          <NodeTypeIcon
            type={data.type}
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span className="truncate text-[13px] font-medium">{nodeLabel(data)}</span>
          {data.issueCount ? (
            <span
              className="ml-auto flex items-center gap-0.5 text-[11px] text-danger"
              title={`${data.issueCount} validation issue(s)`}
            >
              <AlertCircle className="size-3.5" aria-hidden />
              {data.issueCount}
              <span className="sr-only"> validation issues</span>
            </span>
          ) : null}
        </div>
        <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">{id}</p>
        {runtime && meta && StateIcon ? (
          <div className="mt-1.5 flex items-center gap-1 text-[11px]">
            <StateIcon
              aria-hidden
              className={cn(
                'size-3',
                meta.live && 'animate-spin [animation-duration:1.6s]',
                STATE_TEXT[meta.tone],
              )}
            />
            <span className="font-medium">{meta.label}</span>
            {runtime.maxAttempts > 1 ? (
              <span className="text-muted-foreground">
                · attempt {runtime.attempt}/{runtime.maxAttempts}
              </span>
            ) : null}
            {runtime.durationMs !== null ? (
              <span className="ml-auto text-muted-foreground tabular">
                {formatDuration(runtime.durationMs)}
              </span>
            ) : null}
          </div>
        ) : (
          <p className="mt-1 truncate text-[11.5px] text-muted-foreground">
            {nodeSummary(data.type, data.config)}
          </p>
        )}
      </div>
      {def && def.targetHandles.length > 0 ? (
        <Handle type="target" position={Position.Left} id="in" aria-label={`${id} input`} />
      ) : null}
      {sourceHandles.map((h, i) => (
        <Handle
          key={h}
          type="source"
          position={Position.Right}
          id={h}
          aria-label={`${id} ${h} output`}
          style={
            multiHandle ? { top: `${((i + 1) / (sourceHandles.length + 1)) * 100}%` } : undefined
          }
          className={cn(h === 'true' && '!border-success', h === 'false' && '!border-danger')}
        >
          {multiHandle ? (
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 font-mono text-[10px] text-muted-foreground">
              {h}
            </span>
          ) : null}
        </Handle>
      ))}
    </div>
  );
}

export const WorkflowNode = memo(WorkflowNodeCard);
export const nodeTypes = { workflow: WorkflowNode };
