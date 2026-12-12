import type { Edge, Node } from '@xyflow/react';
import type { RetryPolicy, WorkflowSettings } from '@flowforge/workflow-schema';
import type { Schemas } from '@/lib/api';

export interface NodeRuntime {
  state: Schemas['NodeState'];
  attempt: number;
  maxAttempts: number;
  durationMs: number | null;
  nextAttemptAt: string | null;
}

export interface WorkflowNodeData extends Record<string, unknown> {
  type: string;
  typeVersion: number;
  name?: string;
  config: Record<string, unknown>;
  retryPolicy?: RetryPolicy;
  timeoutMs?: number;
  /** Set only in the read-only execution view. */
  runtime?: NodeRuntime;
  /** Validation issue count for this node (editor only). */
  issueCount?: number;
}

export type EditorNode = Node<WorkflowNodeData, 'workflow'>;
export type EditorEdge = Edge;

export interface GraphState {
  nodes: EditorNode[];
  edges: EditorEdge[];
  settings: WorkflowSettings;
}
