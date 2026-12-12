import { Background, BackgroundVariant, Controls, ReactFlow, ReactFlowProvider, type NodeMouseHandler } from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { useMemo } from 'react';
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
export function ReadOnlyGraph({ definition, presentation, runtime, edgeStates, selectedNodeId, onNodeClick, ariaLabel }: ReadOnlyGraphProps) {
  const colorMode = useTheme((s) => s.resolved);
  const base = useMemo(() => definitionToGraph(definition, presentation), [definition, presentation]);
  const nodes = useMemo<EditorNode[]>(
    () =>
      base.nodes.map((n) => {
        const rt = runtime?.[n.id];
        return { ...n, selected: n.id === selectedNodeId, draggable: false, connectable: false, data: rt ? { ...n.data, runtime: rt } : n.data };
      }),
    [base.nodes, runtime, selectedNodeId],
  );
  const edges = useMemo<EditorEdge[]>(
    () => base.edges.map((e) => ({ ...e, type: 'smoothstep', className: edgeStates?.[e.id] ?? undefined, focusable: false })),
    [base.edges, edgeStates],
  );
  const handleClick: NodeMouseHandler<EditorNode> = (_e, node) => onNodeClick?.(node.id);
  return (
    <ReactFlowProvider>
      <ReactFlow<EditorNode, EditorEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodeClick={handleClick}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={!!onNodeClick}
        deleteKeyCode={null}
        fitView
        fitViewOptions={{ padding: 0.15, maxZoom: 1.1 }}
        minZoom={0.2}
        forceColorMode={colorMode}
        proOptions={{ hideAttribution: true }}
        aria-label={ariaLabel}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="var(--canvas-dot)" />
        <Controls showInteractive={false} position="bottom-left" />
      </ReactFlow>
    </ReactFlowProvider>
  );
}
