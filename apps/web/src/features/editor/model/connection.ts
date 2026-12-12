import { getNodeDefinition } from '@flowforge/workflow-schema';
import type { EditorEdge, EditorNode } from './types';

export interface ConnectionLike {
  source: string | null;
  target: string | null;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

export type ConnectionCheck = { ok: true } | { ok: false; reason: string };

function reaches(from: string, to: string, edges: EditorEdge[]): boolean {
  const out = new Map<string, string[]>();
  for (const e of edges) out.set(e.source, [...(out.get(e.source) ?? []), e.target]);
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === to) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(out.get(id) ?? []));
  }
  return false;
}

/**
 * Editor-side connection rules, mirroring the validator's graph rules so that the canvas cannot
 * produce structurally invalid graphs in the first place. The server re-validates everything.
 */
export function checkConnection(
  conn: ConnectionLike,
  nodes: EditorNode[],
  edges: EditorEdge[],
): ConnectionCheck {
  if (!conn.source || !conn.target)
    return { ok: false, reason: 'Drop the connection on a node input.' };
  if (conn.source === conn.target) return { ok: false, reason: 'A node cannot connect to itself.' };
  const source = nodes.find((n) => n.id === conn.source);
  const target = nodes.find((n) => n.id === conn.target);
  if (!source || !target) return { ok: false, reason: 'Both nodes must exist.' };
  const sourceDef = getNodeDefinition(source.data.type, source.data.typeVersion);
  const targetDef = getNodeDefinition(target.data.type, target.data.typeVersion);
  if (!sourceDef || !targetDef) return { ok: false, reason: 'Unknown node type.' };

  const sourceHandle = conn.sourceHandle ?? sourceDef.sourceHandles[0];
  const targetHandle = conn.targetHandle ?? targetDef.targetHandles[0];
  if (targetDef.category === 'trigger' || targetDef.targetHandles.length === 0) {
    return { ok: false, reason: `${targetDef.label} starts the workflow and cannot have inputs.` };
  }
  if (!sourceHandle || !sourceDef.sourceHandles.includes(sourceHandle)) {
    return { ok: false, reason: `${sourceDef.label} has no "${String(sourceHandle)}" output.` };
  }
  if (!targetHandle || !targetDef.targetHandles.includes(targetHandle)) {
    return { ok: false, reason: `${targetDef.label} has no "${String(targetHandle)}" input.` };
  }
  if (
    edges.some(
      (e) =>
        e.source === conn.source &&
        e.target === conn.target &&
        (e.sourceHandle ?? sourceDef.sourceHandles[0]) === sourceHandle,
    )
  ) {
    return { ok: false, reason: 'These nodes are already connected.' };
  }
  if (!targetDef.multipleInputs && edges.some((e) => e.target === conn.target)) {
    return {
      ok: false,
      reason: `${targetDef.label} accepts one input. Join branches with a Merge node first.`,
    };
  }
  if (reaches(conn.target, conn.source, edges)) {
    return {
      ok: false,
      reason: 'This connection would create a loop. Workflows must flow in one direction.',
    };
  }
  return { ok: true };
}
