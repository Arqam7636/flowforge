import { Trash2 } from 'lucide-react';
import { useId, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  getNodeDefinition,
  type RetryPolicy,
  type ValidationIssue,
} from '@flowforge/workflow-schema';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { NodeTypeIcon } from '../canvas/node-icons';
import { useEditor, useEditorStoreApi } from '../model/context';
import { ancestorsOf, nodeLabel } from '../model/graph';
import type { EditorNode } from '../model/types';
import { NodeForm } from './node-forms';

interface InspectorProps {
  readOnly: boolean;
  workspaceId: string;
  workflowId: string;
  isPublished: boolean;
  issues: ValidationIssue[];
}

export function Inspector(props: InspectorProps) {
  const selected = useEditor(useShallow((s) => s.nodes.filter((n) => n.selected)));
  if (selected.length === 1)
    return <NodeInspector key={selected[0]!.id} node={selected[0]!} {...props} />;
  if (selected.length > 1) {
    return (
      <div className="p-4 text-[13px] text-muted-foreground">
        {selected.length} nodes selected. Copy with ⌘/Ctrl+C, delete with Backspace, or select one
        node to configure it.
      </div>
    );
  }
  return <WorkflowSettingsPanel readOnly={props.readOnly} />;
}

function NodeIdField({ node, readOnly }: { node: EditorNode; readOnly: boolean }) {
  const store = useEditorStoreApi();
  const id = useId();
  const [value, setValue] = useState(node.id);
  const [error, setError] = useState<string | null>(null);
  // The parent remounts this inspector (key = node id) whenever the selected node changes.
  const commit = () => {
    if (value === node.id) return setError(null);
    const err = store.getState().renameNode(node.id, value);
    setError(err);
    if (!err) store.getState().selectOnly(value);
  };
  return (
    <Field
      id={id}
      label="Node id"
      error={error ?? undefined}
      hint="Used in references such as $nodes.<id>.output. Renaming updates references."
    >
      <Input
        id={id}
        className="font-mono text-xs"
        value={value}
        readOnly={readOnly}
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && commit()}
      />
    </Field>
  );
}

function RetrySection({ node, readOnly }: { node: EditorNode; readOnly: boolean }) {
  const store = useEditorStoreApi();
  const ids = {
    enabled: useId(),
    attempts: useId(),
    initial: useId(),
    max: useId(),
    mult: useId(),
  };
  const policy = node.data.retryPolicy;
  const update = (patch: Partial<RetryPolicy> | undefined) =>
    store
      .getState()
      .updateNode(
        node.id,
        { retryPolicy: patch === undefined ? undefined : { maxAttempts: 3, ...policy, ...patch } },
        'retry',
      );
  return (
    <fieldset className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <legend className="text-[13px] font-medium">Retries</legend>
        <Switch
          id={ids.enabled}
          aria-label="Retry on retryable errors"
          checked={!!policy}
          disabled={readOnly}
          onCheckedChange={(on) =>
            update(on ? { maxAttempts: 3, initialDelayMs: 1000, maxDelayMs: 30000 } : undefined)
          }
        />
      </div>
      {policy ? (
        <>
          <div className="grid grid-cols-2 gap-2">
            <Field id={ids.attempts} label="Max attempts" hint="Includes the first.">
              <Input
                id={ids.attempts}
                type="number"
                min={1}
                max={10}
                readOnly={readOnly}
                value={policy.maxAttempts}
                onChange={(e) => update({ maxAttempts: Number(e.target.value) })}
              />
            </Field>
            <Field id={ids.mult} label="Backoff multiplier">
              <Input
                id={ids.mult}
                type="number"
                min={1}
                max={10}
                step={0.5}
                readOnly={readOnly}
                value={policy.backoffMultiplier ?? 2}
                onChange={(e) => update({ backoffMultiplier: Number(e.target.value) })}
              />
            </Field>
            <Field id={ids.initial} label="First delay (ms)">
              <Input
                id={ids.initial}
                type="number"
                min={100}
                readOnly={readOnly}
                value={policy.initialDelayMs ?? 1000}
                onChange={(e) => update({ initialDelayMs: Number(e.target.value) })}
              />
            </Field>
            <Field id={ids.max} label="Max delay (ms)">
              <Input
                id={ids.max}
                type="number"
                min={100}
                readOnly={readOnly}
                value={policy.maxDelayMs ?? 30000}
                onChange={(e) => update({ maxDelayMs: Number(e.target.value) })}
              />
            </Field>
          </div>
          <p className="text-xs text-muted-foreground">
            Only network errors, timeouts on safe requests, 408, 429 and 5xx responses are retried,
            with jittered exponential backoff. Retry-After is honoured up to the max delay.
          </p>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">Off: the first failure fails the node.</p>
      )}
    </fieldset>
  );
}

function ReferenceHelp({ node }: { node: EditorNode }) {
  const edges = useEditor((s) => s.edges);
  const variables = useEditor((s) => s.settings.variables);
  const ancestors = ancestorsOf(node.id, edges);
  const refs = [
    '$trigger.body',
    ...ancestors.map((a) => `$nodes.${a}.output`),
    ...Object.keys(variables ?? {}).map((v) => `$vars.${v}`),
  ];
  return (
    <details className="rounded-sm border border-border">
      <summary className="cursor-pointer px-3 py-2 text-[13px] font-medium">
        Available references
      </summary>
      <div className="border-t border-border px-3 py-2">
        <p className="mb-2 text-xs text-muted-foreground">
          Use <code className="font-mono">{'{{ reference }}'}</code> in text fields; add{' '}
          <code className="font-mono">{'?? "default"'}</code> for optional values. Only nodes that
          always run before this one can be referenced.
        </p>
        <ul className="flex flex-col gap-0.5">
          {refs.map((r) => (
            <li key={r} className="flex items-center justify-between gap-2">
              <code className="truncate font-mono text-xs">{r}</code>
              <CopyButton value={`{{ ${r} }}`} label={`Copy {{ ${r} }}`} />
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}

function NodeInspector({
  node,
  readOnly,
  workspaceId,
  workflowId,
  isPublished,
  issues,
}: InspectorProps & { node: EditorNode }) {
  const store = useEditorStoreApi();
  const def = getNodeDefinition(node.data.type, node.data.typeVersion);
  const nameId = useId();
  const timeoutId = useId();
  const nodeIssues = issues.filter((i) => i.nodeId === node.id);
  const set = (patch: Record<string, unknown>, key: string) => {
    const config = { ...node.data.config, ...patch };
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete config[k];
    store.getState().updateNode(node.id, { config }, key);
  };

  return (
    <div className="flex flex-col">
      <div className="flex items-start gap-2 border-b border-border px-4 py-3">
        <NodeTypeIcon
          type={node.data.type}
          aria-hidden
          className="mt-0.5 size-4 text-muted-foreground"
        />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold">{nodeLabel(node.data)}</h2>
          <p className="text-xs text-muted-foreground">{def?.description}</p>
        </div>
        {!readOnly ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Delete node"
            onClick={() => store.getState().deleteSelection()}
          >
            <Trash2 />
          </Button>
        ) : null}
      </div>
      <div className="flex flex-col gap-4 px-4 py-4">
        {nodeIssues.length > 0 ? (
          <ul
            role="list"
            aria-label="Problems with this node"
            className="flex flex-col gap-1 rounded-sm border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
          >
            {nodeIssues.map((i, idx) => (
              <li key={idx}>{i.message}</li>
            ))}
          </ul>
        ) : null}
        <div className="grid grid-cols-2 gap-2">
          <Field id={nameId} label="Display name">
            <Input
              id={nameId}
              value={node.data.name ?? ''}
              placeholder={def?.label}
              readOnly={readOnly}
              onChange={(e) =>
                store.getState().updateNode(node.id, { name: e.target.value || undefined }, 'name')
              }
            />
          </Field>
          <NodeIdField node={node} readOnly={readOnly} />
        </div>
        <NodeForm
          type={node.data.type}
          config={node.data.config}
          set={set}
          readOnly={readOnly}
          workspaceId={workspaceId}
          workflowId={workflowId}
          isPublished={isPublished}
        />
        {def?.supportsTimeout ? (
          <Field
            id={timeoutId}
            label="Timeout (ms)"
            hint={`Per attempt. Default ${def.defaultTimeoutMs ?? 30000}, max ${def.maxTimeoutMs ?? 300000}.`}
          >
            <Input
              id={timeoutId}
              type="number"
              min={1000}
              max={def.maxTimeoutMs}
              readOnly={readOnly}
              value={node.data.timeoutMs ?? ''}
              placeholder={String(def.defaultTimeoutMs ?? 30000)}
              onChange={(e) =>
                store
                  .getState()
                  .updateNode(
                    node.id,
                    { timeoutMs: e.target.value ? Number(e.target.value) : undefined },
                    'timeout',
                  )
              }
            />
          </Field>
        ) : null}
        {def?.supportsRetry ? <RetrySection node={node} readOnly={readOnly} /> : null}
        {def?.category !== 'trigger' ? <ReferenceHelp node={node} /> : null}
      </div>
    </div>
  );
}

function WorkflowSettingsPanel({ readOnly }: { readOnly: boolean }) {
  const store = useEditorStoreApi();
  const settings = useEditor((s) => s.settings);
  const ids = { timeout: useId(), parallel: useId() };
  const vars = Object.entries(settings.variables ?? {});
  const setVars = (entries: Array<[string, string | number | boolean | null]>) =>
    store
      .getState()
      .setSettings(
        { ...settings, variables: entries.length ? Object.fromEntries(entries) : undefined },
        'vars',
      );
  return (
    <div className="flex flex-col">
      <div className="border-b border-border px-4 py-3">
        <h2 className="text-sm font-semibold">Workflow settings</h2>
        <p className="text-xs text-muted-foreground">Select a node to configure it.</p>
      </div>
      <div className="flex flex-col gap-4 px-4 py-4">
        <Field
          id={ids.timeout}
          label="Workflow timeout (minutes)"
          hint="The execution is stopped and marked timed out after this long. Default 24 hours."
        >
          <Input
            id={ids.timeout}
            type="number"
            min={1}
            readOnly={readOnly}
            value={settings.timeoutMs ? settings.timeoutMs / 60000 : ''}
            placeholder="1440"
            onChange={(e) =>
              store.getState().setSettings(
                {
                  ...settings,
                  timeoutMs: e.target.value
                    ? Math.round(Number(e.target.value) * 60000)
                    : undefined,
                },
                'timeout',
              )
            }
          />
        </Field>
        <Field
          id={ids.parallel}
          label="Max parallel nodes"
          hint="Independent branches run concurrently up to this limit. Default 8."
        >
          <Input
            id={ids.parallel}
            type="number"
            min={1}
            max={64}
            readOnly={readOnly}
            value={settings.maxParallelNodes ?? ''}
            placeholder="8"
            onChange={(e) =>
              store.getState().setSettings(
                {
                  ...settings,
                  maxParallelNodes: e.target.value ? Number(e.target.value) : undefined,
                },
                'parallel',
              )
            }
          />
        </Field>
        <fieldset className="flex flex-col gap-1.5">
          <legend className="mb-1 text-[13px] font-medium">Variables</legend>
          <p className="text-xs text-muted-foreground">
            Non-secret values available as $vars.name. Store secrets as credentials instead.
          </p>
          {vars.map(([k, v], i) => (
            <div key={i} className="flex items-center gap-1.5">
              <Input
                aria-label={`Variable ${i + 1} name`}
                className="h-7 w-2/5 font-mono text-xs"
                value={k}
                readOnly={readOnly}
                onChange={(e) =>
                  setVars(vars.map((x, j) => (j === i ? [e.target.value, x[1]] : x)))
                }
              />
              <Input
                aria-label={`Variable ${i + 1} value`}
                className="h-7 flex-1 font-mono text-xs"
                value={String(v ?? '')}
                readOnly={readOnly}
                onChange={(e) =>
                  setVars(vars.map((x, j) => (j === i ? [x[0], e.target.value] : x)))
                }
              />
              {!readOnly ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove variable ${k}`}
                  onClick={() => setVars(vars.filter((_, j) => j !== i))}
                >
                  <Trash2 />
                </Button>
              ) : null}
            </div>
          ))}
          {!readOnly ? (
            <Button
              variant="ghost"
              size="sm"
              className="self-start"
              onClick={() => setVars([...vars, [`var_${vars.length + 1}`, '']])}
            >
              Add variable
            </Button>
          ) : null}
        </fieldset>
      </div>
    </div>
  );
}
