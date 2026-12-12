import {
  Background,
  BackgroundVariant,
  Controls,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  type NodeMouseHandler,
} from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { useEffect, useMemo } from 'react';
import type { WorkflowDefinition, WorkflowPresentation } from '@flowforge/workflow-schema';
import { useTheme } from '@/lib/theme';
import { definitionToGraph } from '../model/graph';
import type { EditorEdge, EditorNode, NodeRuntime } from '../model/types';
import { nodeTypes } from './workflow-node';

export type EdgeRuntimeState = 'active' | 'inactive' | 'running' | undefined;

interface ReadOnlyGraphProps {
  definition: WorkflowDefinition;
  presentation?: WorkflowPresentation;
  runtime?: Record<string, NodeRuntime>;
  edgeStates?: Record<string, EdgeRuntimeState>;
  selectedNodeId?: string | null;
  onNodeClick?: (nodeId: string) => void;
  ariaLabel: string;
}

/** Non-editable rendering of an immutable version, optionally overlaid with execution state. */
export function ReadOnlyGraph({
  definition,
  presentation,
  runtime,
  edgeStates,
  selectedNodeId,
  onNodeClick,
  ariaLabel,
}: ReadOnlyGraphProps) {
  const colorMode = useTheme((s) => s.resolved);
  const base = useMemo(
    () => definitionToGraph(definition, presentation),
    [definition, presentation],
  );
  // React Flow owns node state (including measured dimensions). Runtime overlays update only
  // `data`/`selected` in place; recreating node objects on every update (the page re-renders each
  // second while an execution is active) made React Flow treat them as unmeasured and hide them.
  const [nodes, setNodes, onNodesChange] = useNodesState<EditorNode>([]);
  useEffect(() => {
    setNodes(base.nodes.map((n) => ({ ...n, draggable: false, connectable: false })));
  }, [base.nodes, setNodes]);
  useEffect(() => {
    setNodes((current) =>
      current.map((n) => {
        const rt = runtime?.[n.id];
        const selected = n.id === selectedNodeId;
        const prevRt = (n.data as { runtime?: NodeRuntime }).runtime;
        if (n.selected === selected && sameRuntime(prevRt, rt)) return n;
        return {
          ...n,
          selected,
          data: rt ? { ...n.data, runtime: rt } : { ...n.data, runtime: undefined },
        };
      }),
    );
  }, [runtime, selectedNodeId, setNodes, nodes.length]);
  const edges = useMemo<EditorEdge[]>(
    () =>
      base.edges.map((e) => ({
        ...e,
        type: 'smoothstep',
        className: edgeStates?.[e.id] ?? undefined,
        focusable: false,
      })),
    [base.edges, edgeStates],
  );
  const handleClick: NodeMouseHandler<EditorNode> = (_e, node) => onNodeClick?.(node.id);
  return (
    <ReactFlowProvider>
      <ReactFlow<EditorNode, EditorEdge>
        nodes={nodes}
        onNodesChange={onNodesChange}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodeClick={handleClick}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={!!onNodeClick}
        deleteKeyCode={null}
        fitView
        fitViewOptions={{ padding: '15%', maxZoom: 1.1 }}
        minZoom={0.2}
        forceColorMode={colorMode}
        proOptions={{ hideAttribution: true }}
        aria-label={ariaLabel}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={20}
          size={1.2}
          color="var(--canvas-dot)"
        />
        <Controls showInteractive={false} position="bottom-left" />
      </ReactFlow>
    </ReactFlowProvider>
  );
}

function sameRuntime(a: NodeRuntime | undefined, b: NodeRuntime | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.state === b.state &&
    a.attempt === b.attempt &&
    a.maxAttempts === b.maxAttempts &&
    a.durationMs === b.durationMs &&
    a.nextAttemptAt === b.nextAttemptAt
  );
}
