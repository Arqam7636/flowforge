import * as compiled from './generated/validators.js';
import type { AjvError, CompiledValidator } from './generated/validators.js';
import { validateCron, isValidTimezone } from './cron.js';
import { analyzeExpression, parseTemplate } from './expressions.js';
import { computeAncestors, reachableFrom, topologicalSort, type GraphEdge } from './graph.js';
import {
  getNodeDefinition,
  isKnownNodeType,
  isTriggerType,
  EXPRESSION_FIELDS,
  type NodeTypeDefinition,
} from './registry.js';
import {
  DEFAULT_LIMITS,
  type ValidationCode,
  type ValidationIssue,
  type ValidationLimits,
  type ValidationResult,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowNode,
} from './types.js';

const DEFAULT_WORKFLOW_TIMEOUT_MS = 24 * 60 * 60 * 1000;
// Characters never allowed in an address (whitespace is checked separately).
const EMAIL_FORBIDDEN = new Set(['@', '<', '>', '(', ')', ',', ';', ':', '"']);

/**
 * Linear-time email shape check: exactly one "@", a non-empty local part, and a domain containing
 * a dot with at least one character on each side (identical to the Go validator's rule). Written without a backtracking regex so that
 * crafted input cannot trigger polynomial-time matching.
 */
export function isEmailAddress(value: string): boolean {
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@')) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  // Same rule as the original pattern X+\.X+: some dot with at least one character on each side.
  if (!domain.slice(1, -1).includes('.')) return false;
  for (const part of [local, domain]) {
    for (const ch of part) {
      if (EMAIL_FORBIDDEN.has(ch) || /\s/.test(ch)) return false;
    }
  }
  return true;
}

// The node type and version come from the (untrusted) workflow document. The validator is found by
// comparing names against this fixed list of the module's own exported functions, never by indexing
// a container with a key built from that input, so the callee can only ever be one of these
// functions (a Map lookup was still reported by CodeQL as js/unvalidated-dynamic-method-call).
const configValidators: ReadonlyArray<readonly [string, CompiledValidator]> = Object.freeze(
  Object.entries(compiled as unknown as Record<string, unknown>).filter(
    (entry): entry is [string, CompiledValidator] => typeof entry[1] === 'function',
  ),
);

function findConfigValidator(nodeType: string, typeVersion: number): CompiledValidator | undefined {
  const wanted = `${nodeType}_v${typeVersion}`;
  for (const [name, validator] of configValidators) {
    if (name === wanted) return validator;
  }
  return undefined;
}

function formatAjvErrors(errors: AjvError[] | null | undefined): string {
  if (!errors || errors.length === 0) return 'does not match schema';
  return errors
    .slice(0, 5)
    .map((e) => `${e.instancePath || '/'} ${e.message ?? e.keyword}`)
    .join('; ');
}

function hasTemplate(s: string): boolean {
  return s.includes('{{');
}

/**
 * Validates a workflow definition. Pure and deterministic; the API calls it on save (for
 * feedback) and on publish (authoritatively). The Go engine re-validates independently.
 */
export function validateWorkflow(
  input: unknown,
  limits: ValidationLimits = DEFAULT_LIMITS,
): ValidationResult {
  const errors: ValidationIssue[] = [];
  const add = (
    code: ValidationCode,
    message: string,
    extra: Omit<ValidationIssue, 'code' | 'message'> = {},
  ) => errors.push({ code, message, ...extra });

  if (!compiled.workflow(input)) {
    add(
      'SCHEMA_VIOLATION',
      `Workflow definition is malformed: ${formatAjvErrors(compiled.workflow.errors)}`,
    );
    return { valid: false, errors };
  }
  const def = input as WorkflowDefinition;

  if (def.nodes.length > limits.maxNodes) {
    add(
      'TOO_MANY_NODES',
      `Workflow has ${def.nodes.length} nodes; the limit is ${limits.maxNodes}.`,
    );
  }
  if (def.edges.length > limits.maxEdges) {
    add(
      'TOO_MANY_EDGES',
      `Workflow has ${def.edges.length} edges; the limit is ${limits.maxEdges}.`,
    );
  }

  // ---- Nodes ---------------------------------------------------------------------------
  const nodes = new Map<string, WorkflowNode>();
  const defs = new Map<string, NodeTypeDefinition>();
  def.nodes.forEach((node, i) => {
    const path = `/nodes/${i}`;
    if (nodes.has(node.id)) {
      add('DUPLICATE_NODE_ID', `Node id "${node.id}" is used more than once.`, {
        nodeId: node.id,
        path,
      });
      return;
    }
    nodes.set(node.id, node);
    if (!isKnownNodeType(node.type)) {
      add('UNKNOWN_NODE_TYPE', `Node type "${node.type}" is not supported.`, {
        nodeId: node.id,
        path: `${path}/type`,
      });
      return;
    }
    const nodeDef = getNodeDefinition(node.type, node.typeVersion);
    if (!nodeDef) {
      add(
        'UNSUPPORTED_NODE_VERSION',
        `Version ${node.typeVersion} of "${node.type}" is not supported.`,
        {
          nodeId: node.id,
          path: `${path}/typeVersion`,
        },
      );
      return;
    }
    defs.set(node.id, nodeDef);
    validateNodeConfig(node, nodeDef, path, def, add);
  });

  const triggers = [...defs.entries()]
    .filter(([, d]) => d.category === 'trigger')
    .map(([id]) => id);
  // A trigger whose version is unsupported was already reported; do not also call it missing.
  if (triggers.length === 0 && ![...nodes.values()].some((n) => isTriggerType(n.type))) {
    add('MISSING_TRIGGER', 'A workflow needs exactly one trigger node.');
  } else if (triggers.length > 1) {
    add(
      'MULTIPLE_TRIGGERS',
      `A workflow must have exactly one trigger; found ${triggers.join(', ')}.`,
    );
  }

  // ---- Edges ---------------------------------------------------------------------------
  const edgeIds = new Set<string>();
  const edgeKeys = new Set<string>();
  const graphEdges: Array<GraphEdge & { id: string }> = [];
  def.edges.forEach((edge: WorkflowEdge, i) => {
    const path = `/edges/${i}`;
    if (edgeIds.has(edge.id)) {
      add('DUPLICATE_EDGE_ID', `Edge id "${edge.id}" is used more than once.`, {
        edgeId: edge.id,
        path,
      });
      return;
    }
    edgeIds.add(edge.id);
    if (!nodes.has(edge.source) || !nodes.has(edge.target)) {
      const missing = nodes.has(edge.source) ? edge.target : edge.source;
      add('EDGE_UNKNOWN_NODE', `Edge "${edge.id}" references unknown node "${missing}".`, {
        edgeId: edge.id,
        path,
      });
      return;
    }
    if (edge.source === edge.target) {
      add('SELF_LOOP', `Edge "${edge.id}" connects node "${edge.source}" to itself.`, {
        edgeId: edge.id,
        path,
      });
      return;
    }
    const sourceDef = defs.get(edge.source);
    const targetDef = defs.get(edge.target);
    if (targetDef?.category === 'trigger') {
      add('TRIGGER_HAS_INCOMING', `Trigger "${edge.target}" cannot have incoming edges.`, {
        edgeId: edge.id,
        path,
      });
      return;
    }
    const key = `${edge.source}\u0000${edge.sourceHandle}\u0000${edge.target}\u0000${edge.targetHandle}`;
    if (edgeKeys.has(key)) {
      add('DUPLICATE_EDGE', `Edge "${edge.id}" duplicates another connection.`, {
        edgeId: edge.id,
        path,
      });
      return;
    }
    edgeKeys.add(key);
    if (sourceDef && !sourceDef.sourceHandles.includes(edge.sourceHandle)) {
      add(
        'INVALID_SOURCE_HANDLE',
        `"${edge.source}" has no output "${edge.sourceHandle}" (expected ${sourceDef.sourceHandles.join(' or ')}).`,
        { edgeId: edge.id, path: `${path}/sourceHandle` },
      );
    }
    if (targetDef && !targetDef.targetHandles.includes(edge.targetHandle)) {
      add('INVALID_TARGET_HANDLE', `"${edge.target}" has no input "${edge.targetHandle}".`, {
        edgeId: edge.id,
        path: `${path}/targetHandle`,
      });
    }
    graphEdges.push({ id: edge.id, source: edge.source, target: edge.target });
  });

  // ---- Fan-in rules --------------------------------------------------------------------
  const incomingCount = new Map<string, number>();
  for (const e of graphEdges) incomingCount.set(e.target, (incomingCount.get(e.target) ?? 0) + 1);
  for (const [id, nodeDef] of defs) {
    const count = incomingCount.get(id) ?? 0;
    if (nodeDef.multipleInputs) {
      if (count < 2) {
        add('MERGE_TOO_FEW_INPUTS', `Merge node "${id}" needs at least two incoming connections.`, {
          nodeId: id,
        });
      }
    } else if (count > 1) {
      add(
        'MULTIPLE_INCOMING',
        `Node "${id}" has ${count} incoming connections; use a Merge node to join branches.`,
        {
          nodeId: id,
        },
      );
    }
  }

  // ---- Structure -----------------------------------------------------------------------
  const nodeIds = [...nodes.keys()];
  const order = topologicalSort(nodeIds, graphEdges);
  if (order === null) {
    add('CYCLE', 'The workflow contains a cycle; workflows must be directed acyclic graphs.');
  }
  if (triggers.length === 1) {
    const reachable = reachableFrom(triggers[0]!, graphEdges);
    for (const id of nodeIds) {
      if (!reachable.has(id)) {
        add('UNREACHABLE_NODE', `Node "${id}" is not connected to the trigger.`, { nodeId: id });
      }
    }
  }

  // ---- Reference scoping ---------------------------------------------------------------
  if (order !== null) {
    const ancestors = computeAncestors(order, graphEdges);
    def.nodes.forEach((node, i) => {
      if (!defs.has(node.id) || nodes.get(node.id) !== node) return;
      for (const { reference, path } of collectReferences(node)) {
        if (reference.root !== 'nodes') continue;
        const target = reference.nodeId!;
        if (!nodes.has(target)) {
          add('INVALID_REFERENCE', `Node "${node.id}" references unknown node "${target}".`, {
            nodeId: node.id,
            path: `/nodes/${i}/config${path}`,
          });
        } else if (!ancestors.get(node.id)?.has(target)) {
          add(
            'REFERENCE_NOT_ANCESTOR',
            `Node "${node.id}" references "${target}", which does not run before it on every path.`,
            { nodeId: node.id, path: `/nodes/${i}/config${path}` },
          );
        }
      }
    });
  }

  return { valid: errors.length === 0, errors };
}

function collectReferences(node: WorkflowNode) {
  const refs: ReturnType<typeof analyzeExpression>['references'] = [];
  for (const { value, path } of expressionValues(node))
    refs.push(...analyzeExpression(value, path).references);
  return refs;
}

/** Yields every expression-bearing value of a node together with its config-relative pointer. */
function expressionValues(node: WorkflowNode): Array<{ value: unknown; path: string }> {
  const out: Array<{ value: unknown; path: string }> = [];
  const config = node.config;
  if (node.type === 'condition') {
    const walk = (c: unknown, path: string) => {
      if (c === null || typeof c !== 'object') return;
      const cond = c as Record<string, unknown>;
      if (Array.isArray(cond.all)) cond.all.forEach((x, i) => walk(x, `${path}/all/${i}`));
      else if (Array.isArray(cond.any)) cond.any.forEach((x, i) => walk(x, `${path}/any/${i}`));
      else if (cond.not !== undefined) walk(cond.not, `${path}/not`);
      else {
        out.push({ value: cond.left, path: `${path}/left` });
        if ('right' in cond) out.push({ value: cond.right, path: `${path}/right` });
      }
    };
    walk(config.condition, '/condition');
    return out;
  }
  for (const field of EXPRESSION_FIELDS[node.type] ?? []) {
    const value = config[field];
    if (value === undefined) continue;
    if ((field === 'headers' || field === 'query') && Array.isArray(value)) {
      value.forEach((h: { value?: unknown }, i) =>
        out.push({ value: h.value, path: `/${field}/${i}/value` }),
      );
    } else {
      out.push({ value, path: `/${field}` });
    }
  }
  return out;
}

type AddFn = (
  code: ValidationCode,
  message: string,
  extra?: Omit<ValidationIssue, 'code' | 'message'>,
) => void;

function validateNodeConfig(
  node: WorkflowNode,
  nodeDef: NodeTypeDefinition,
  path: string,
  def: WorkflowDefinition,
  add: AddFn,
): void {
  const validator = findConfigValidator(node.type, node.typeVersion);
  if (typeof validator !== 'function') {
    add(
      'UNSUPPORTED_NODE_VERSION',
      `No configuration schema for ${node.type} v${node.typeVersion}.`,
      { nodeId: node.id },
    );
    return;
  }
  if (!validator(node.config)) {
    add(
      'INVALID_NODE_CONFIG',
      `"${node.id}" configuration is invalid: ${formatAjvErrors(validator.errors)}`,
      {
        nodeId: node.id,
        path: `${path}/config`,
      },
    );
    return;
  }

  // Retry and timeout settings.
  if (node.retryPolicy) {
    if (!nodeDef.supportsRetry) {
      add('INVALID_RETRY_POLICY', `"${nodeDef.label}" nodes do not support retries.`, {
        nodeId: node.id,
        path: `${path}/retryPolicy`,
      });
    } else {
      const initial = node.retryPolicy.initialDelayMs ?? 1000;
      const max = node.retryPolicy.maxDelayMs ?? 30000;
      if (initial > max) {
        add(
          'INVALID_RETRY_POLICY',
          `initialDelayMs (${initial}) must not exceed maxDelayMs (${max}).`,
          {
            nodeId: node.id,
            path: `${path}/retryPolicy`,
          },
        );
      }
    }
  }
  if (node.timeoutMs !== undefined) {
    if (!nodeDef.supportsTimeout) {
      add('INVALID_TIMEOUT', `"${nodeDef.label}" nodes do not accept a timeout.`, {
        nodeId: node.id,
        path: `${path}/timeoutMs`,
      });
    } else if (node.timeoutMs < 1000 || node.timeoutMs > (nodeDef.maxTimeoutMs ?? 300000)) {
      add(
        'INVALID_TIMEOUT',
        `timeoutMs must be between 1000 and ${nodeDef.maxTimeoutMs ?? 300000}.`,
        {
          nodeId: node.id,
          path: `${path}/timeoutMs`,
        },
      );
    }
  }

  const c = node.config;
  const configIssue = (message: string, sub = '') =>
    add('INVALID_NODE_CONFIG', `"${node.id}": ${message}`, {
      nodeId: node.id,
      path: `${path}/config${sub}`,
    });

  // Expression syntax.
  for (const { value, path: p } of expressionValues(node)) {
    for (const issue of analyzeExpression(value, p).issues) {
      add('INVALID_EXPRESSION', `"${node.id}": ${issue.message}`, {
        nodeId: node.id,
        path: `${path}/config${issue.path}`,
      });
    }
  }

  switch (node.type) {
    case 'schedule_trigger': {
      const cronError = validateCron(String(c.cron));
      if (cronError)
        add('INVALID_CRON', `Invalid cron expression: ${cronError}.`, {
          nodeId: node.id,
          path: `${path}/config/cron`,
        });
      if (!isValidTimezone(String(c.timezone))) {
        add('INVALID_TIMEZONE', `Unknown IANA timezone "${String(c.timezone)}".`, {
          nodeId: node.id,
          path: `${path}/config/timezone`,
        });
      }
      break;
    }
    case 'http_request': {
      if (c.method === 'GET' && c.body !== undefined)
        configIssue('GET requests cannot have a body', '/body');
      if (c.credentialPlacement !== undefined && c.credentialId === undefined) {
        configIssue('credentialPlacement requires credentialId', '/credentialPlacement');
      }
      const url = String(c.url);
      if (!hasTemplate(url) && !isHttpUrl(url))
        configIssue('url must be an absolute http(s) URL', '/url');
      break;
    }
    case 'email_notification': {
      (c.to as string[]).forEach((addr, i) => {
        if (!hasTemplate(addr) && !isEmailAddress(addr))
          configIssue(`"${addr}" is not a valid email address`, `/to/${i}`);
      });
      break;
    }
    case 'condition':
      validateConditionOperands(c.condition, '/condition', configIssue);
      break;
    case 'delay': {
      const timeout = def.settings?.timeoutMs ?? DEFAULT_WORKFLOW_TIMEOUT_MS;
      if (Number(c.durationMs) >= timeout) {
        add(
          'INVALID_TIMEOUT',
          `Delay of ${String(c.durationMs)} ms exceeds the workflow timeout of ${timeout} ms.`,
          {
            nodeId: node.id,
            path: `${path}/config/durationMs`,
          },
        );
      }
      break;
    }
    default:
      break;
  }
}

function validateConditionOperands(
  cond: unknown,
  path: string,
  issue: (m: string, p: string) => void,
): void {
  const c = cond as Record<string, unknown>;
  if (Array.isArray(c.all))
    return c.all.forEach((x, i) => validateConditionOperands(x, `${path}/all/${i}`, issue));
  if (Array.isArray(c.any))
    return c.any.forEach((x, i) => validateConditionOperands(x, `${path}/any/${i}`, issue));
  if (c.not !== undefined) return validateConditionOperands(c.not, `${path}/not`, issue);
  const unary = c.op === 'exists' || c.op === 'not_exists';
  if (unary && 'right' in c)
    issue(`operator "${String(c.op)}" does not take a right operand`, path);
  if (!unary && !('right' in c)) issue(`operator "${String(c.op)}" requires a right operand`, path);
}

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.length > 0;
  } catch {
    return false;
  }
}

/** Convenience for callers that only need the template parser (e.g. the editor's autocompletion). */
export { parseTemplate };
