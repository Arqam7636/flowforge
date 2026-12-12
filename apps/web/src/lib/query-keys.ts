/** Query key factory: every server-state key is built here so invalidation stays precise. */
export const qk = {
  me: ['me'] as const,
  sessions: ['sessions'] as const,
  nodeTypes: ['node-types'] as const,
  workspace: (ws: string) => ['ws', ws] as const,
  members: (ws: string) => ['ws', ws, 'members'] as const,
  invitations: (ws: string) => ['ws', ws, 'invitations'] as const,
  audit: (ws: string, filters: object = {}) => ['ws', ws, 'audit', filters] as const,
  overview: (ws: string, range: string) => ['ws', ws, 'overview', range] as const,
  workflows: (ws: string) => ['ws', ws, 'workflows'] as const,
  workflowList: (ws: string, filters: object) => ['ws', ws, 'workflows', 'list', filters] as const,
  workflow: (ws: string, id: string) => ['ws', ws, 'workflows', 'detail', id] as const,
  versions: (ws: string, id: string) => ['ws', ws, 'workflows', 'detail', id, 'versions'] as const,
  version: (ws: string, id: string, v: number) =>
    ['ws', ws, 'workflows', 'detail', id, 'versions', v] as const,
  workflowWebhook: (ws: string, id: string) =>
    ['ws', ws, 'workflows', 'detail', id, 'webhook'] as const,
  executions: (ws: string) => ['ws', ws, 'executions'] as const,
  executionList: (ws: string, filters: object) =>
    ['ws', ws, 'executions', 'list', filters] as const,
  execution: (ws: string, id: string) => ['ws', ws, 'executions', 'detail', id] as const,
  executionNodes: (ws: string, id: string) =>
    ['ws', ws, 'executions', 'detail', id, 'nodes'] as const,
  executionEvents: (ws: string, id: string) =>
    ['ws', ws, 'executions', 'detail', id, 'events'] as const,
  credentials: (ws: string) => ['ws', ws, 'credentials'] as const,
  schedules: (ws: string) => ['ws', ws, 'schedules'] as const,
  webhooks: (ws: string) => ['ws', ws, 'webhooks'] as const,
};
