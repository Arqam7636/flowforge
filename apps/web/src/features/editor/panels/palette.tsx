import { useReactFlow } from '@xyflow/react';
import { Search } from 'lucide-react';
import { nextNodePosition } from '../model/graph';
import { useMemo, useState } from 'react';
import { NODE_REGISTRY, type NodeCategory } from '@flowforge/workflow-schema';
import { Input } from '@/components/ui/input';
import { NodeTypeIcon } from '../canvas/node-icons';
import { PALETTE_MIME } from '../canvas/editor-canvas';
import { useEditor, useEditorStoreApi } from '../model/context';

const CATEGORY_LABEL: Record<NodeCategory, string> = {
  trigger: 'Triggers',
  action: 'Actions',
  logic: 'Logic',
  data: 'Data',
  flow: 'Flow control',
  utility: 'Utilities',
};
const ORDER: NodeCategory[] = ['trigger', 'action', 'logic', 'data', 'flow', 'utility'];

export function Palette({ disabled }: { disabled: boolean }) {
  const [query, setQuery] = useState('');
  const store = useEditorStoreApi();
  const hasTrigger = useEditor((s) => s.nodes.some((n) => n.data.type.endsWith('_trigger')));
  const { screenToFlowPosition } = useReactFlow();

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const items = NODE_REGISTRY.filter(
      (d) =>
        !q ||
        d.label.toLowerCase().includes(q) ||
        d.description.toLowerCase().includes(q) ||
        d.type.includes(q),
    );
    return ORDER.map((c) => ({ category: c, items: items.filter((d) => d.category === c) })).filter(
      (g) => g.items.length > 0,
    );
  }, [query]);

  const addAtCenter = (type: string) => {
    const canvas = document.querySelector('.react-flow');
    const rect = canvas?.getBoundingClientRect();
    const center = rect
      ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      : { x: 400, y: 300 };
    const p = screenToFlowPosition(center);
    const next = nextNodePosition(store.getState().nodes);
    store.getState().addNode(type, next ?? { x: p.x - 110, y: p.y - 30 });
    store.getState().requestFit();
  };

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-border p-2.5">
        <label htmlFor="palette-search" className="sr-only">
          Search nodes
        </label>
        <div className="relative">
          <Search
            aria-hidden
            className="absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            id="palette-search"
            placeholder="Search nodes"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-7 pl-7 text-[13px]"
          />
        </div>
      </div>
      <div className="flex-1 overflow-y-auto p-2">
        {groups.map((g) => (
          <section key={g.category} className="mb-3" aria-labelledby={`palette-${g.category}`}>
            <h3
              id={`palette-${g.category}`}
              className="px-1 pb-1 text-xs font-medium text-muted-foreground"
            >
              {CATEGORY_LABEL[g.category]}
            </h3>
            <ul className="flex flex-col gap-0.5">
              {g.items.map((d) => {
                const blocked = disabled || (d.category === 'trigger' && hasTrigger);
                return (
                  <li key={d.type}>
                    <button
                      draggable={!blocked}
                      disabled={blocked}
                      onDragStart={(e) => {
                        e.dataTransfer.setData(PALETTE_MIME, d.type);
                        e.dataTransfer.effectAllowed = 'copy';
                      }}
                      onClick={() => addAtCenter(d.type)}
                      title={
                        blocked && !disabled
                          ? 'A workflow has exactly one trigger. Remove the current trigger first.'
                          : d.description
                      }
                      className="flex w-full cursor-grab items-start gap-2 rounded-sm px-1.5 py-1.5 text-left hover:bg-surface-2 active:cursor-grabbing disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <NodeTypeIcon
                        type={d.type}
                        aria-hidden
                        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                      />
                      <span className="min-w-0">
                        <span className="block text-[13px] font-medium leading-tight">
                          {d.label}
                        </span>
                        <span className="block text-xs leading-snug text-muted-foreground">
                          {d.description}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
        {groups.length === 0 ? (
          <p className="px-1 text-[13px] text-muted-foreground">No node matches “{query}”.</p>
        ) : null}
      </div>
      <p className="border-t border-border p-2.5 text-xs text-muted-foreground">
        Drag onto the canvas, or click to add.
      </p>
    </div>
  );
}
