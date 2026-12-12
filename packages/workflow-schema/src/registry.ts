import registryJson from '../schema/registry.v1.json' with { type: 'json' };

export type NodeCategory = 'trigger' | 'action' | 'logic' | 'data' | 'flow' | 'utility';

export interface NodeTypeDefinition {
  type: string;
  typeVersion: number;
  category: NodeCategory;
  label: string;
  description: string;
  sourceHandles: string[];
  targetHandles: string[];
  multipleInputs?: boolean;
  supportsRetry: boolean;
  supportsTimeout: boolean;
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  /** Which process executes the node: triggers and delays never reach a worker. */
  executor: 'orchestrator' | 'worker';
}

export const NODE_REGISTRY: readonly NodeTypeDefinition[] =
  registryJson.nodes as NodeTypeDefinition[];

const byKey = new Map(NODE_REGISTRY.map((d) => [`${d.type}@${d.typeVersion}`, d]));
const knownTypes = new Set(NODE_REGISTRY.map((d) => d.type));

export function isKnownNodeType(type: string): boolean {
  return knownTypes.has(type);
}

export function getNodeDefinition(
  type: string,
  typeVersion: number,
): NodeTypeDefinition | undefined {
  return byKey.get(`${type}@${typeVersion}`);
}

export function isTriggerType(type: string): boolean {
  return NODE_REGISTRY.some((d) => d.type === type && d.category === 'trigger');
}

/** Node types that accept dynamic value expressions, and the config fields that hold them. */
export const EXPRESSION_FIELDS: Readonly<Record<string, readonly string[]>> = {
  http_request: ['url', 'headers', 'query', 'body'],
  transform: ['output'],
  log: ['message', 'fields'],
  email_notification: ['to', 'subject', 'text'],
};
