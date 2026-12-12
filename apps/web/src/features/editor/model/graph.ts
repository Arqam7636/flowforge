import {
  getNodeDefinition,
  topologicalSort,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowPresentation,
  type WorkflowSettings,
} from '@flowforge/workflow-schema';
import type { EditorEdge, EditorNode, GraphState, WorkflowNodeData } from './types';

export const NODE_WIDTH = 220;
const COLUMN_GAP = 300;
const ROW_GAP = 110;

const ID_BASE: Record<string, string> = {
  manual_trigger: 'trigger',
  webhook_trigger: 'webhook',
  schedule_trigger: 'schedule',
  http_request: 'http',
  condition: 'condition',
  transform: 'transform',
  delay: 'delay',
  merge: 'merge',
  log: 'log',
  email_notification: 'email',
};

/** Readable, unique node id matching ^[a-z][a-z0-9_]{0,63}$: `http`, `http_2`, … */
export function nextNodeId(type: string, existing: Iterable<string>): string {
  const taken = new Set(existing);
  const base =
    (ID_BASE[type] ?? type.replace(/[^a-z0-9_]/g, '_').replace(/^[^a-z]+/, '')) || 'node';
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base}_${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function nextEdgeId(existing: Iterable<string>): string {
  const taken = new Set(existing);
  for (let i = 1; ; i++) {
    const candidate = `e${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Starting configuration for a newly added node; chosen to be close to valid. */
export function defaultConfig(type: string): Record<string, unknown> {
  switch (type) {
    case 'schedule_trigger':
      return { cron: '0 9 * * 1-5', timezone: 'UTC', missedRunPolicy: 'catch_up_one' };
    case 'http_request':
      return { method: 'GET', url: 'https://' };
    case 'condition':
      return { condition: { left: '{{ $trigger.body.value }}', op: 'eq', right: true } };
    case 'transform':
      return { output: { value: '{{ $trigger.body }}' } };
    case 'delay':
      return { durationMs: 60_000 };
    case 'log':
      return { level: 'info', message: 'Reached {{ $trigger.body }}' };
    case 'email_notification':
      return { to: [], subject: 'Workflow notification', text: '' };
    default:
      return {};
  }
}

/** Positions nodes in columns by longest-path depth from the roots; used when a definition has no layout. */
export function autoLayout(
  def: Pick<WorkflowDefinition, 'nodes' | 'edges'>,
): Record<string, { x: number; y: number }> {
  const ids = def.nodes.map((n) => n.id);
  const order = topologicalSort(ids, def.edges) ?? ids;
  const depth = new Map<string, number>(ids.map((id) => [id, 0]));
  for (const id of order) {
    for (const e of def.edges) {
      if (e.source === id)
        depth.set(e.target, Math.max(depth.get(e.target) ?? 0, (depth.get(id) ?? 0) + 1));
    }
  }
  const rows = new Map<number, number>();
  const positions: Record<string, { x: number; y: number }> = {};
  for (const id of order) {
    const d = depth.get(id) ?? 0;
    const row = rows.get(d) ?? 0;
    rows.set(d, row + 1);
    positions[id] = { x: d * COLUMN_GAP, y: row * ROW_GAP };
  }
  return positions;
}

export function definitionToGraph(
  def: WorkflowDefinition,
  presentation: WorkflowPresentation = {},
): GraphState {
  const fallback = autoLayout(def);
  const nodes: EditorNode[] = def.nodes.map((n) => {
    const data: WorkflowNodeData = {
      type: n.type,
      typeVersion: n.typeVersion,
      config: structuredClone(n.config),
    };
    if (n.name !== undefined) data.name = n.name;
    if (n.retryPolicy !== undefined) data.retryPolicy = { ...n.retryPolicy };
    if (n.timeoutMs !== undefined) data.timeoutMs = n.timeoutMs;
    return {
      id: n.id,
      type: 'workflow',
      position: presentation.nodes?.[n.id] ?? fallback[n.id] ?? { x: 0, y: 0 },
      data,
      deletable: true,
    };
  });
  const edges: EditorEdge[] = def.edges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    sourceHandle: e.sourceHandle,
    targetHandle: e.targetHandle,
  }));
  return { nodes, edges, settings: structuredClone(def.settings ?? {}) };
}

function cleanSettings(settings: WorkflowSettings): WorkflowSettings | undefined {
  const out: WorkflowSettings = {};
  if (settings.timeoutMs !== undefined) out.timeoutMs = settings.timeoutMs;
  if (settings.maxParallelNodes !== undefined) out.maxParallelNodes = settings.maxParallelNodes;
  if (settings.variables && Object.keys(settings.variables).length > 0)
    out.variables = settings.variables;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Executable semantics only. Positions, selection and runtime overlays never leak into it. */
export function graphToDefinition(
  state: Pick<GraphState, 'nodes' | 'edges' | 'settings'>,
): WorkflowDefinition {
  const nodes: WorkflowNode[] = state.nodes.map((n) => {
    const node: WorkflowNode = {
      id: n.id,
      type: n.data.type,
      typeVersion: n.data.typeVersion,
      config: n.data.config,
    };
    if (n.data.name) node.name = n.data.name;
    if (n.data.retryPolicy) node.retryPolicy = n.data.retryPolicy;
    if (n.data.timeoutMs !== undefined) node.timeoutMs = n.data.timeoutMs;
    return node;
  });
  const edges: WorkflowEdge[] = state.edges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    sourceHandle: e.sourceHandle ?? 'out',
    targetHandle: e.targetHandle ?? 'in',
  }));
  const def: WorkflowDefinition = { schemaVersion: 1, nodes, edges };
  const settings = cleanSettings(state.settings);
  if (settings) def.settings = settings;
  return def;
}

export function graphToPresentation(
  nodes: EditorNode[],
  viewport?: { x: number; y: number; zoom: number },
): WorkflowPresentation {
  const presentation: WorkflowPresentation = {
    nodes: Object.fromEntries(
      nodes.map((n) => [n.id, { x: Math.round(n.position.x), y: Math.round(n.position.y) }]),
    ),
  };
  if (viewport)
    presentation.viewport = {
      x: Math.round(viewport.x),
      y: Math.round(viewport.y),
      zoom: Number(viewport.zoom.toFixed(3)),
    };
  return presentation;
}

export function nodeLabel(data: Pick<WorkflowNodeData, 'type' | 'typeVersion' | 'name'>): string {
  return data.name || getNodeDefinition(data.type, data.typeVersion)?.label || data.type;
}

/** Transitive predecessors of `nodeId` (for reference suggestions). */
export function ancestorsOf(
  nodeId: string,
  edges: Array<{ source: string; target: string }>,
): string[] {
  const incoming = new Map<string, string[]>();
  for (const e of edges) incoming.set(e.target, [...(incoming.get(e.target) ?? []), e.source]);
  const seen = new Set<string>();
  const stack = [...(incoming.get(nodeId) ?? [])];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id) || id === nodeId) continue;
    seen.add(id);
    stack.push(...(incoming.get(id) ?? []));
  }
  return [...seen].sort();
}

const NODE_W = 240;
const NODE_H = 90;

/**
 * Where a node added by click (palette or command palette) should go: one column to the right of
 * the selected node — or of the right-most node when nothing is selected — moved down until it
 * does not overlap an existing node. Returns null for an empty canvas (caller centres it).
 */
export function nextNodePosition(
  nodes: ReadonlyArray<{ position: { x: number; y: number }; selected?: boolean }>,
): { x: number; y: number } | null {
  if (nodes.length === 0) return null;
  const anchor =
    nodes.find((n) => n.selected) ?? nodes.reduce((a, b) => (b.position.x > a.position.x ? b : a));
  const candidate = { x: anchor.position.x + COLUMN_GAP, y: anchor.position.y };
  const overlaps = (p: { x: number; y: number }) =>
    nodes.some(
      (n) => Math.abs(n.position.x - p.x) < NODE_W && Math.abs(n.position.y - p.y) < NODE_H,
    );
  for (let i = 0; i < 50 && overlaps(candidate); i++) candidate.y += ROW_GAP;
  return candidate;
}
