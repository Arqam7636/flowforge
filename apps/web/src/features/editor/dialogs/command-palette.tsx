import { Command } from 'cmdk';
import { Dialog as D } from 'radix-ui';
import { NODE_REGISTRY } from '@flowforge/workflow-schema';
import { NodeTypeIcon } from '../canvas/node-icons';
import { useEditor } from '../model/context';
import { nodeLabel } from '../model/graph';

export function CommandPalette({
  open,
  onOpenChange,
  onFocusNode,
  onAddNode,
  readOnly,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onFocusNode: (id: string) => void;
  onAddNode: (type: string) => void;
  readOnly: boolean;
}) {
  const nodes = useEditor((s) => s.nodes);
  const itemClass =
    'flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-[13px] data-[selected=true]:bg-surface-2';
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/30" />
        <D.Content
          className="fixed left-1/2 top-[15vh] z-50 w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 overflow-hidden rounded-lg border border-border bg-surface shadow-[var(--shadow-overlay)]"
          aria-describedby={undefined}
        >
          <D.Title className="sr-only">Find or add a node</D.Title>
          <Command label="Find or add a node" loop>
            <Command.Input
              autoFocus
              placeholder="Search nodes in this workflow or node types…"
              className="h-10 w-full border-b border-border bg-transparent px-3 text-sm outline-none"
            />
            <Command.List className="max-h-80 overflow-y-auto p-1">
              <Command.Empty className="px-3 py-6 text-center text-[13px] text-muted-foreground">
                No matches.
              </Command.Empty>
              <Command.Group
                heading="In this workflow"
                className="text-xs text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1"
              >
                {nodes.map((n) => {
                  return (
                    <Command.Item
                      key={n.id}
                      value={`go ${n.id} ${nodeLabel(n.data)}`}
                      onSelect={() => {
                        onFocusNode(n.id);
                        onOpenChange(false);
                      }}
                      className={itemClass}
                    >
                      <NodeTypeIcon
                        type={n.data.type}
                        className="size-4 text-muted-foreground"
                        aria-hidden
                      />
                      <span className="text-foreground">{nodeLabel(n.data)}</span>
                      <code className="ml-auto font-mono text-[11px]">{n.id}</code>
                    </Command.Item>
                  );
                })}
              </Command.Group>
              {!readOnly ? (
                <Command.Group
                  heading="Add a node"
                  className="text-xs text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1"
                >
                  {NODE_REGISTRY.map((d) => {
                    return (
                      <Command.Item
                        key={d.type}
                        value={`add ${d.label} ${d.type}`}
                        onSelect={() => {
                          onAddNode(d.type);
                          onOpenChange(false);
                        }}
                        className={itemClass}
                      >
                        <NodeTypeIcon
                          type={d.type}
                          className="size-4 text-muted-foreground"
                          aria-hidden
                        />
                        <span className="text-foreground">Add {d.label}</span>
                      </Command.Item>
                    );
                  })}
                </Command.Group>
              ) : null}
            </Command.List>
          </Command>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
