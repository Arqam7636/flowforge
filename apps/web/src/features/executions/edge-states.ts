import type { WorkflowDefinition } from '@flowforge/workflow-schema';
import type { EdgeRuntimeState } from '@/features/editor/canvas/readonly-graph';
import type { NodeState } from './stream-reducer';

interface NodeInfo {
  state: NodeState;
  output?: unknown;
}

const NOT_SUCCESS_TERMINAL = new Set<NodeState>([
  'FAILED',
  'SKIPPED',
  'CANCELLED',
  'TIMED_OUT',
  'OUTCOME_UNKNOWN',
]);

/**
 * Mirrors the orchestrator's edge resolution for display: a succeeded node activates its
 * outgoing edges (a condition only those on the selected handle); any other terminal state
 * deactivates them. Unresolved edges get no class.
 */
export function computeEdgeStates(
  definition: Pick<WorkflowDefinition, 'nodes' | 'edges'>,
  nodes: Record<string, NodeInfo | undefined>,
  durable: Record<string, 'UNRESOLVED' | 'ACTIVE' | 'INACTIVE'> = {},
): Record<string, EdgeRuntimeState> {
  const types = new Map(definition.nodes.map((n) => [n.id, n.type]));
  const out: Record<string, EdgeRuntimeState> = {};
  for (const e of definition.edges) {
    // Prefer the orchestrator's durable resolution; infer only for edges it has not resolved yet
    // (live SSE updates arrive before the node list is refetched).
    const resolved = durable[e.id];
    if (resolved === 'INACTIVE') {
      out[e.id] = 'inactive';
      continue;
    }
    if (resolved === 'ACTIVE') {
      out[e.id] = nodes[e.target]?.state === 'RUNNING' ? 'running' : 'active';
      continue;
    }
    const source = nodes[e.source];
    if (!source) continue;
    if (NOT_SUCCESS_TERMINAL.has(source.state)) {
      out[e.id] = 'inactive';
      continue;
    }
    if (source.state !== 'SUCCEEDED') continue;
    let selected = true;
    if (types.get(e.source) === 'condition') {
      const result = (source.output as { result?: unknown } | null | undefined)?.result;
      if (typeof result !== 'boolean') continue; // output not loaded yet
      selected = e.sourceHandle === (result ? 'true' : 'false');
    }
    if (!selected) {
      out[e.id] = 'inactive';
      continue;
    }
    out[e.id] = nodes[e.target]?.state === 'RUNNING' ? 'running' : 'active';
  }
  return out;
}
