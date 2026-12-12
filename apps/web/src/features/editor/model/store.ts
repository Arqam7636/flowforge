import type { EdgeChangeset, NodeChangeset, Viewport, XYPosition } from '@xyflow/react';
import {
  getNodeDefinition,
  NODE_REGISTRY,
  type WorkflowDefinition,
  type WorkflowPresentation,
  type WorkflowSettings,
} from '@flowforge/workflow-schema';
import { createStore } from 'zustand/vanilla';
import { checkConnection, type ConnectionCheck, type ConnectionLike } from './connection';
import {
  defaultConfig,
  definitionToGraph,
  graphToDefinition,
  graphToPresentation,
  nextEdgeId,
  nextNodeId,
} from './graph';
import type { EditorEdge, EditorNode, WorkflowNodeData } from './types';

export const HISTORY_LIMIT = 100;
const COALESCE_WINDOW_MS = 800;
const PASTE_OFFSET = 40;

interface Snapshot {
  nodes: EditorNode[];
  edges: EditorEdge[];
  settings: WorkflowSettings;
}

interface Clipboard {
  nodes: EditorNode[];
  edges: EditorEdge[];
  pasteCount: number;
}

export interface EditorState {
  nodes: EditorNode[];
  edges: EditorEdge[];
  settings: WorkflowSettings;
  viewport: Viewport | undefined;
  /** Incremented to ask the canvas to fit the view once every node has been measured. */
  fitRequest: number;
  past: Snapshot[];
  future: Snapshot[];
  /** Incremented on every change that must be saved. */
  version: number;
  /** `version` at the last successful save (or load). */
  savedVersion: number;
  /** Server draft revision the local state is based on (optimistic concurrency). */
  revision: number;
  clipboard: Clipboard | null;
  dragging: boolean;
  lastCoalesce: { key: string; at: number } | null;

  load: (input: {
    definition: WorkflowDefinition;
    presentation?: WorkflowPresentation;
    revision: number;
  }) => void;
  onNodesChange: (changes: NodeChangeset<EditorNode>) => void;
  onEdgesChange: (changes: EdgeChangeset<EditorEdge>) => void;
  connect: (conn: ConnectionLike) => ConnectionCheck;
  addNode: (type: string, position: XYPosition) => string | null;
  updateNode: (id: string, patch: Partial<WorkflowNodeData>, coalesceKey?: string) => void;
  renameNode: (id: string, newId: string) => string | null;
  setSettings: (settings: WorkflowSettings, coalesceKey?: string) => void;
  setViewport: (viewport: Viewport) => void;
  requestFit: () => void;
  selectOnly: (id: string | null) => void;
  deleteSelection: () => void;
  copySelection: () => number;
  paste: () => number;
  undo: () => void;
  redo: () => void;
  markSaved: (savedVersion: number, revision: number) => void;
  setRevision: (revision: number) => void;
  definition: () => WorkflowDefinition;
  presentation: () => WorkflowPresentation;
}

export type EditorStore = ReturnType<typeof createEditorStore>;

const NODE_ID = /^[a-z][a-z0-9_]{0,63}$/;
/** type → typeVersion used for new nodes (the latest registered version). */
const NODE_TYPES_V1 = new Map(NODE_REGISTRY.map((d) => [d.type, d.typeVersion]));

export function createEditorStore(now: () => number = () => Date.now()) {
  return createStore<EditorState>()((set, get) => {
    const snapshot = (): Snapshot => {
      const { nodes, edges, settings } = get();
      return { nodes, edges, settings };
    };

    /** Records the current state for undo. Consecutive edits with the same key are coalesced. */
    const pushHistory = (coalesceKey?: string) => {
      const { past, lastCoalesce } = get();
      const t = now();
      if (
        coalesceKey &&
        lastCoalesce &&
        lastCoalesce.key === coalesceKey &&
        t - lastCoalesce.at < COALESCE_WINDOW_MS
      ) {
        set({ lastCoalesce: { key: coalesceKey, at: t } });
        return;
      }
      set({
        past: [...past, snapshot()].slice(-HISTORY_LIMIT),
        future: [],
        lastCoalesce: coalesceKey ? { key: coalesceKey, at: t } : null,
      });
    };

    const bump = () => set((s) => ({ version: s.version + 1 }));

    const restore = (snap: Snapshot) => ({
      nodes: snap.nodes.map((n) => (n.selected ? { ...n, selected: false } : n)),
      edges: snap.edges.map((e) => (e.selected ? { ...e, selected: false } : e)),
      settings: snap.settings,
    });

    return {
      nodes: [],
      edges: [],
      settings: {},
      viewport: undefined,
      fitRequest: 0,
      past: [],
      future: [],
      version: 0,
      savedVersion: 0,
      revision: 0,
      clipboard: null,
      dragging: false,
      lastCoalesce: null,

      load: ({ definition, presentation, revision }) => {
        const graph = definitionToGraph(definition, presentation);
        set({
          ...graph,
          viewport: presentation?.viewport,
          past: [],
          future: [],
          version: 0,
          savedVersion: 0,
          revision,
          dragging: false,
          lastCoalesce: null,
        });
      },

      onNodesChange: (changes) => {
        const list = changes.toArray();
        const removes = list.some((c) => c.type === 'remove');
        const positions = list.filter((c) => c.type === 'position');
        const dragStart =
          positions.some((c) => c.type === 'position' && c.dragging) && !get().dragging;
        const dragEnd = positions.some((c) => c.type === 'position' && c.dragging === false);
        if (removes || dragStart) pushHistory();
        set((s) => ({
          nodes: changes.applyTo(s.nodes),
          dragging: dragStart ? true : dragEnd ? false : s.dragging,
        }));
        if (removes) {
          // Removing nodes also removes their edges.
          const ids = new Set(get().nodes.map((n) => n.id));
          set((s) => ({ edges: s.edges.filter((e) => ids.has(e.source) && ids.has(e.target)) }));
        }
        if (removes || dragEnd) bump();
      },

      onEdgesChange: (changes) => {
        const removes = changes.toArray().some((c) => c.type === 'remove');
        if (removes) pushHistory();
        set((s) => ({ edges: changes.applyTo(s.edges) }));
        if (removes) bump();
      },

      connect: (conn) => {
        const { nodes, edges } = get();
        const check = checkConnection(conn, nodes, edges);
        if (!check.ok) return check;
        const source = nodes.find((n) => n.id === conn.source)!;
        const target = nodes.find((n) => n.id === conn.target)!;
        const sourceDef = getNodeDefinition(source.data.type, source.data.typeVersion)!;
        const targetDef = getNodeDefinition(target.data.type, target.data.typeVersion)!;
        pushHistory();
        set({
          edges: [
            ...edges,
            {
              id: nextEdgeId(edges.map((e) => e.id)),
              source: source.id,
              target: target.id,
              sourceHandle: conn.sourceHandle ?? sourceDef.sourceHandles[0]!,
              targetHandle: conn.targetHandle ?? targetDef.targetHandles[0]!,
            },
          ],
        });
        bump();
        return check;
      },

      addNode: (type, position) => {
        const def = NODE_TYPES_V1.get(type);
        if (!def) return null;
        const { nodes } = get();
        const id = nextNodeId(
          type,
          nodes.map((n) => n.id),
        );
        pushHistory();
        set({
          nodes: [
            ...nodes.map((n) => (n.selected ? { ...n, selected: false } : n)),
            {
              id,
              type: 'workflow',
              position,
              selected: true,
              data: { type, typeVersion: def, config: defaultConfig(type) },
            },
          ],
        });
        bump();
        return id;
      },

      updateNode: (id, patch, coalesceKey) => {
        pushHistory(coalesceKey ? `${id}:${coalesceKey}` : undefined);
        set((s) => ({
          nodes: s.nodes.map((n) => {
            if (n.id !== id) return n;
            const data = { ...n.data, ...patch };
            // `undefined` in a patch removes the optional property.
            for (const key of Object.keys(patch) as Array<keyof WorkflowNodeData>) {
              if (patch[key] === undefined) delete data[key];
            }
            return { ...n, data };
          }),
        }));
        bump();
      },

      renameNode: (id, newId) => {
        const { nodes } = get();
        if (id === newId) return null;
        if (!NODE_ID.test(newId))
          return 'Use lowercase letters, digits and underscores, starting with a letter.';
        if (nodes.some((n) => n.id === newId)) return `Another node already uses "${newId}".`;
        pushHistory();
        // References are plain text inside config values; rewrite `$nodes.<id>.output` occurrences.
        const pattern = new RegExp(`\\$nodes\\.${id}\\.output(?![A-Za-z0-9_])`, 'g');
        const rewrite = (config: Record<string, unknown>) =>
          JSON.parse(JSON.stringify(config).replace(pattern, `$nodes.${newId}.output`)) as Record<
            string,
            unknown
          >;
        set((s) => ({
          nodes: s.nodes.map((n) => {
            const config = rewrite(n.data.config);
            return n.id === id
              ? { ...n, id: newId, data: { ...n.data, config } }
              : { ...n, data: { ...n.data, config } };
          }),
          edges: s.edges.map((e) => ({
            ...e,
            source: e.source === id ? newId : e.source,
            target: e.target === id ? newId : e.target,
          })),
        }));
        bump();
        return null;
      },

      setSettings: (settings, coalesceKey) => {
        pushHistory(coalesceKey ? `settings:${coalesceKey}` : undefined);
        set({ settings });
        bump();
      },

      // Viewport is presentation: saved with the draft but not an undoable edit.
      setViewport: (viewport) => set({ viewport }),
      requestFit: () => set((s) => ({ fitRequest: s.fitRequest + 1 })),

      selectOnly: (id) =>
        set((s) => ({
          nodes: s.nodes.map((n) =>
            n.id === id
              ? n.selected
                ? n
                : { ...n, selected: true }
              : n.selected
                ? { ...n, selected: false }
                : n,
          ),
          edges: s.edges.map((e) => (e.selected ? { ...e, selected: false } : e)),
        })),

      deleteSelection: () => {
        const { nodes, edges } = get();
        const removedNodes = new Set(
          nodes.filter((n) => n.selected && n.deletable !== false).map((n) => n.id),
        );
        const keptEdges = edges.filter(
          (e) => !e.selected && !removedNodes.has(e.source) && !removedNodes.has(e.target),
        );
        if (removedNodes.size === 0 && keptEdges.length === edges.length) return;
        pushHistory();
        set({ nodes: nodes.filter((n) => !removedNodes.has(n.id)), edges: keptEdges });
        bump();
      },

      copySelection: () => {
        const { nodes, edges } = get();
        const selected = nodes.filter((n) => n.selected);
        if (selected.length === 0) return 0;
        const ids = new Set(selected.map((n) => n.id));
        set({
          clipboard: {
            nodes: structuredClone(selected),
            edges: structuredClone(edges.filter((e) => ids.has(e.source) && ids.has(e.target))),
            pasteCount: 0,
          },
        });
        return selected.length;
      },

      paste: () => {
        const { clipboard, nodes, edges } = get();
        if (!clipboard || clipboard.nodes.length === 0) return 0;
        const hasTrigger = nodes.some(
          (n) => getNodeDefinition(n.data.type, n.data.typeVersion)?.category === 'trigger',
        );
        const offset = PASTE_OFFSET * (clipboard.pasteCount + 1);
        const taken = new Set(nodes.map((n) => n.id));
        const idMap = new Map<string, string>();
        const pasted: EditorNode[] = [];
        for (const n of clipboard.nodes) {
          // A workflow has exactly one trigger; do not paste a second one.
          if (
            hasTrigger &&
            getNodeDefinition(n.data.type, n.data.typeVersion)?.category === 'trigger'
          )
            continue;
          const id = nextNodeId(n.data.type, taken);
          taken.add(id);
          idMap.set(n.id, id);
          pasted.push({
            ...structuredClone(n),
            id,
            selected: true,
            position: { x: n.position.x + offset, y: n.position.y + offset },
          });
        }
        if (pasted.length === 0) return 0;
        const edgeIds = new Set(edges.map((e) => e.id));
        const pastedEdges: EditorEdge[] = [];
        for (const e of clipboard.edges) {
          const source = idMap.get(e.source);
          const target = idMap.get(e.target);
          if (!source || !target) continue;
          const id = nextEdgeId(edgeIds);
          edgeIds.add(id);
          pastedEdges.push({ ...e, id, source, target, selected: false });
        }
        pushHistory();
        set({
          nodes: [...nodes.map((n) => (n.selected ? { ...n, selected: false } : n)), ...pasted],
          edges: [...edges, ...pastedEdges],
          clipboard: { ...clipboard, pasteCount: clipboard.pasteCount + 1 },
        });
        bump();
        return pasted.length;
      },

      undo: () => {
        const { past, future } = get();
        const prev = past.at(-1);
        if (!prev) return;
        set({
          ...restore(prev),
          past: past.slice(0, -1),
          future: [snapshot(), ...future].slice(0, HISTORY_LIMIT),
          lastCoalesce: null,
        });
        bump();
      },

      redo: () => {
        const { past, future } = get();
        const next = future[0];
        if (!next) return;
        set({
          ...restore(next),
          past: [...past, snapshot()].slice(-HISTORY_LIMIT),
          future: future.slice(1),
          lastCoalesce: null,
        });
        bump();
      },

      markSaved: (savedVersion, revision) => set({ savedVersion, revision }),
      setRevision: (revision) => set({ revision }),
      definition: () => graphToDefinition(get()),
      presentation: () => graphToPresentation(get().nodes, get().viewport),
    };
  });
}
