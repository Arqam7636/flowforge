import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  useReactFlow,
  type NodeChangeset,
  type Connection,
  type FinalConnectionState,
  type IsValidConnection,
} from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { toast } from 'sonner';
import type { ValidationIssue } from '@flowforge/workflow-schema';
import { useTheme } from '@/lib/theme';
import { checkConnection } from '../model/connection';
import { useEditor, useEditorStoreApi } from '../model/context';
import type { EditorEdge, EditorNode } from '../model/types';
import { nodeTypes } from './workflow-node';

export const PALETTE_MIME = 'application/x-flowforge-node';

interface CanvasProps {
  readOnly: boolean;
  issues: ValidationIssue[];
}

export function EditorCanvas({ readOnly, issues }: CanvasProps) {
  const store = useEditorStoreApi();
  const nodes = useEditor((s) => s.nodes);
  const edges = useEditor((s) => s.edges);
  const onNodesChange = useEditor((s) => s.onNodesChange);
  const onEdgesChange = useEditor((s) => s.onEdgesChange);
  const setViewport = useEditor((s) => s.setViewport);
  const [initialViewport] = useState(() => store.getState().viewport);
  const { screenToFlowPosition, fitView } = useReactFlow();
  // Fit after click-to-add once React Flow has measured the new node (it reports that with a
  // `dimensions` change); fitting earlier leaves the new node outside the view.
  const fitRequest = useEditor((s) => s.fitRequest);
  const fitPending = useRef(false);
  const handledFit = useRef(fitRequest);
  useEffect(() => {
    if (fitRequest !== handledFit.current) {
      handledFit.current = fitRequest;
      fitPending.current = true;
    }
  }, [fitRequest]);
  const handleNodesChange = useCallback(
    (changes: NodeChangeset<EditorNode>) => {
      onNodesChange(changes);
      if (fitPending.current && changes.toArray().some((c) => c.type === 'dimensions')) {
        fitPending.current = false;
        requestAnimationFrame(() => void fitView({ padding: '12%', maxZoom: 1, duration: 200 }));
      }
    },
    [onNodesChange, fitView],
  );
  const colorMode = useTheme((s) => s.resolved);

  // Attach validation issue counts without re-creating unchanged node objects, so memoised
  // node components only re-render when their own data changes.
  const issueCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const i of issues) if (i.nodeId) counts.set(i.nodeId, (counts.get(i.nodeId) ?? 0) + 1);
    return counts;
  }, [issues]);
  const [cache] = useState(() => new WeakMap<EditorNode, { count: number; node: EditorNode }>());
  const displayNodes = useMemo(
    () =>
      nodes.map((n) => {
        const count = issueCounts.get(n.id) ?? 0;
        if ((n.data.issueCount ?? 0) === count) return n;
        const hit = cache.get(n);
        if (hit && hit.count === count) return hit.node;
        const node = { ...n, data: { ...n.data, issueCount: count } };
        cache.set(n, { count, node });
        return node;
      }),
    [nodes, issueCounts, cache],
  );

  const isValidConnection = useCallback<IsValidConnection<EditorEdge>>(
    (c) => {
      const s = store.getState();
      return checkConnection(c, s.nodes, s.edges).ok;
    },
    [store],
  );

  const onConnect = useCallback(
    (c: Connection) => {
      const result = store.getState().connect(c);
      if (!result.ok) toast.error(result.reason);
    },
    [store],
  );

  // Explain why a drop on a node was refused (isValidConnection only returns a boolean).
  const onConnectEnd = useCallback(
    (_event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      if (state.isValid || !state.fromNode || !state.toNode) return;
      const s = store.getState();
      const from = state.fromHandle;
      const conn =
        from?.type === 'target'
          ? {
              source: state.toNode.id,
              target: state.fromNode.id,
              sourceHandle: state.toHandle?.id ?? null,
              targetHandle: from.id ?? null,
            }
          : {
              source: state.fromNode.id,
              target: state.toNode.id,
              sourceHandle: from?.id ?? null,
              targetHandle: state.toHandle?.id ?? null,
            };
      const result = checkConnection(conn, s.nodes, s.edges);
      if (!result.ok) toast.error(result.reason);
    },
    [store],
  );

  const onDragOver = useCallback((event: DragEvent) => {
    if (!event.dataTransfer.types.includes(PALETTE_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }, []);

  const onDrop = useCallback(
    (event: DragEvent) => {
      const type = event.dataTransfer.getData(PALETTE_MIME);
      if (!type || readOnly) return;
      event.preventDefault();
      const position = screenToFlowPosition({ x: event.clientX, y: event.clientY });
      store.getState().addNode(type, { x: position.x - 110, y: position.y - 30 });
    },
    [readOnly, screenToFlowPosition, store],
  );

  return (
    <div className="h-full w-full" onDragOver={onDragOver} onDrop={onDrop}>
      <ReactFlow<EditorNode, EditorEdge>
        nodes={displayNodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={handleNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onConnectEnd={onConnectEnd}
        isValidConnection={isValidConnection}
        onMoveEnd={(_e, vp) => setViewport(vp)}
        defaultViewport={initialViewport}
        fitView={!initialViewport}
        fitViewOptions={{ padding: '20%', maxZoom: 1.2 }}
        minZoom={0.2}
        maxZoom={2}
        forceColorMode={colorMode}
        nodesDraggable={!readOnly}
        nodesConnectable={!readOnly}
        edgesReconnectable={false}
        deleteKeyCode={readOnly ? null : ['Delete', 'Backspace']}
        multiSelectionKeyCode={['Meta', 'Control']}
        selectionKeyCode="Shift"
        snapToGrid
        snapGrid={[10, 10]}
        defaultEdgeOptions={{ type: 'smoothstep' }}
        proOptions={{ hideAttribution: true }}
        aria-label="Workflow canvas"
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={20}
          size={1.2}
          color="var(--canvas-dot)"
        />
        <Controls showInteractive={false} position="bottom-left" />
        <MiniMap
          pannable
          zoomable
          position="bottom-right"
          nodeStrokeWidth={2}
          ariaLabel="Minimap"
        />
      </ReactFlow>
    </div>
  );
}
