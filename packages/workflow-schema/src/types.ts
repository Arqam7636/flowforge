export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface RetryPolicy {
  maxAttempts: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  backoffMultiplier?: number;
  jitter?: 'none' | 'full';
}

export interface WorkflowNode {
  id: string;
  type: string;
  typeVersion: number;
  name?: string;
  config: Record<string, unknown>;
  retryPolicy?: RetryPolicy;
  timeoutMs?: number;
}

export interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle: string;
  targetHandle: string;
}

export interface WorkflowSettings {
  timeoutMs?: number;
  maxParallelNodes?: number;
  variables?: Record<string, JsonPrimitive>;
}

export interface WorkflowDefinition {
  schemaVersion: 1;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  settings?: WorkflowSettings;
}

/** Editor-only data; never consulted by the engine. */
export interface WorkflowPresentation {
  nodes?: Record<string, { x: number; y: number }>;
  viewport?: { x: number; y: number; zoom: number };
}

export const VALIDATION_CODES = [
  'SCHEMA_VIOLATION',
  'TOO_MANY_NODES',
  'TOO_MANY_EDGES',
  'DUPLICATE_NODE_ID',
  'DUPLICATE_EDGE_ID',
  'DUPLICATE_EDGE',
  'UNKNOWN_NODE_TYPE',
  'UNSUPPORTED_NODE_VERSION',
  'INVALID_NODE_CONFIG',
  'MISSING_TRIGGER',
  'MULTIPLE_TRIGGERS',
  'EDGE_UNKNOWN_NODE',
  'INVALID_SOURCE_HANDLE',
  'INVALID_TARGET_HANDLE',
  'SELF_LOOP',
  'TRIGGER_HAS_INCOMING',
  'MULTIPLE_INCOMING',
  'MERGE_TOO_FEW_INPUTS',
  'CYCLE',
  'UNREACHABLE_NODE',
  'INVALID_EXPRESSION',
  'INVALID_REFERENCE',
  'REFERENCE_NOT_ANCESTOR',
  'INVALID_RETRY_POLICY',
  'INVALID_TIMEOUT',
  'INVALID_CRON',
  'INVALID_TIMEZONE',
] as const;

export type ValidationCode = (typeof VALIDATION_CODES)[number];

export interface ValidationIssue {
  code: ValidationCode;
  message: string;
  nodeId?: string;
  edgeId?: string;
  /** JSON pointer into the definition, when the issue concerns a specific value. */
  path?: string;
}

export interface ValidationResult {
  valid: boolean;
  errors: ValidationIssue[];
}

export interface ValidationLimits {
  maxNodes: number;
  maxEdges: number;
}

export const DEFAULT_LIMITS: ValidationLimits = { maxNodes: 100, maxEdges: 200 };
