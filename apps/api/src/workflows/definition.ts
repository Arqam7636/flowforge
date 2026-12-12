import { canonicalJson, isTriggerType } from '@flowforge/workflow-schema';
import { createHash } from 'node:crypto';

export interface DefinitionNode {
  id: string;
  type: string;
  typeVersion: number;
  config: Record<string, unknown>;
  [k: string]: unknown;
}

export interface DefinitionLike {
  schemaVersion: number;
  nodes: DefinitionNode[];
  edges: unknown[];
  settings?: Record<string, unknown>;
  [k: string]: unknown;
}

export const DEFAULT_DEFINITION: DefinitionLike = {
  schemaVersion: 1,
  nodes: [{ id: 'trigger', type: 'manual_trigger', typeVersion: 1, config: {} }],
  edges: [],
};

export const DEFAULT_PRESENTATION = { nodes: { trigger: { x: 80, y: 160 } } };

export function definitionHash(definition: unknown): string {
  return createHash('sha256').update(canonicalJson(definition)).digest('hex');
}

export function findTrigger(definition: DefinitionLike): DefinitionNode | undefined {
  return definition.nodes.find((n) => isTriggerType(n.type));
}

export function triggerTypeOf(
  definition: DefinitionLike,
): 'manual' | 'webhook' | 'schedule' | null {
  const t = findTrigger(definition)?.type;
  if (t === 'manual_trigger') return 'manual';
  if (t === 'webhook_trigger') return 'webhook';
  if (t === 'schedule_trigger') return 'schedule';
  return null;
}

/** Removes credential references for export; they are workspace-specific identifiers. */
export function stripCredentials(definition: DefinitionLike): {
  definition: DefinitionLike;
  required: Array<{ nodeId: string; field: string }>;
} {
  const required: Array<{ nodeId: string; field: string }> = [];
  const copy = structuredClone(definition);
  for (const node of copy.nodes) {
    if (node.config && typeof node.config === 'object' && 'credentialId' in node.config) {
      delete node.config.credentialId;
      required.push({ nodeId: node.id, field: 'credentialId' });
    }
  }
  return { definition: copy, required };
}
